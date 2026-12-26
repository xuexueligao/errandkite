// Errandkite client used by the MCP server. It has no Node-only imports, so
// tests run it against the real Worker app inside the Workers runtime.
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import type { ClientEvmSigner } from "@x402/evm";

export const KITE_TESTNET = "eip155:2368";
export const PIEUSD = "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A";
const PIEUSD_DECIMALS = 18;
/** pieUSD's own EIP-712 domain. The SDK signs with whatever name/version the challenge's extra names. */
export const PIEUSD_DOMAIN = { name: "pieUSD", version: "1" } as const;
/**
 * The longest authorization this client signs. The SDK sets validBefore to now + maxTimeoutSeconds,
 * so a refused payment stays settleable for that long. Errandkite asks for 120 seconds.
 */
export const MAX_AUTHORIZATION_SECONDS = 600;

/** Statuses in which the reward is on its way back to the payer, or already there. */
const REFUND_STATUSES = new Set(["refunding", "refunded"]);

/** What the agent keeps for each bounty it posted. The manage token is the only proof of ownership. */
export interface SavedBounty {
  id: string;
  manage_token: string;
  question: string;
  reward_usd: string;
  posted_at: number;
}

export interface TokenStore {
  get(id: string): Promise<SavedBounty | undefined>;
  save(bounty: SavedBounty): Promise<void>;
  list(): Promise<SavedBounty[]>;
}

export class MemoryTokenStore implements TokenStore {
  private items = new Map<string, SavedBounty>();
  async get(id: string) {
    return this.items.get(id);
  }
  async save(bounty: SavedBounty) {
    this.items.set(bounty.id, bounty);
  }
  async list() {
    return [...this.items.values()];
  }
}

export interface ClientOptions {
  /** e.g. https://errandkite.example.workers.dev */
  baseUrl: string;
  /** Signs the x402 payment. Without it, post_bounty explains how to configure one. */
  signer: ClientEvmSigner | null;
  /** The most this client will ever pay for one bounty, as a decimal string. */
  maxRewardUsd: string;
  store: TokenStore;
  fetch?: typeof fetch;
  /** Unix seconds; injected in tests so the client and the server share one clock. */
  now?: () => number;
}

/** list_my_bounties looks up the status of at most this many bounties, newest first. */
export const MAX_STATUS_LOOKUPS = 50;

/**
 * Answer text per get_answers page, in characters. A bounty takes up to 50
 * answers of up to 2,000 characters, about 100,000 in all. Claude Code does
 * not show a tool result over 50,000 characters or 25,000 tokens in the
 * conversation; it saves it to a file the agent has to read back, and the
 * whole dump lands in the agent's context at once. Pages of this size are
 * shown inline (Chinese text is about a token a character).
 */
export const ANSWER_PAGE_CHARS = 12_000;
/** Status lookups run this many at a time. */
const LOOKUP_CONCURRENCY = 5;

/** Statuses in which nothing is left for the poster to do. */
const FINISHED_STATUSES = new Set(["paid", "refunding", "refunded"]);

/** Where a listed bounty stands; "unknown" when the lookup failed, "not_checked" past MAX_STATUS_LOOKUPS. */
interface BountyState {
  status: string;
  answer_count?: number;
  expires_at?: number;
  error?: string;
}

/** An error worth showing to the agent as is. */
export class ErrandkiteError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** "0.10" -> 100000000000000000n with integer math; null if it is not a plain decimal. */
export function usdToUnits(value: string): bigint | null {
  const match = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(value.trim());
  if (!match) return null;
  return BigInt(match[1] + (match[2] ?? "").padEnd(PIEUSD_DECIMALS, "0"));
}

export interface PostBountyInput {
  question: string;
  reward_usd: string;
  ttl_seconds?: number;
  /** "manual" marks a human test, so stats keep it apart from real agent bounties. */
  source?: "agent" | "manual";
}

export class ErrandkiteClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRewardUnits: bigint;
  private readonly options: ClientOptions;
  /** Paid bounties whose token the store failed to write; usable until this process exits. */
  private readonly unsaved = new Map<string, SavedBounty>();

  constructor(options: ClientOptions) {
    this.options = options;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    const max = usdToUnits(options.maxRewardUsd);
    if (max === null || max <= 0n) throw new ErrandkiteError(`maxRewardUsd must be a positive decimal, got "${options.maxRewardUsd}"`);
    this.maxRewardUnits = max;
  }

  /** Link to the bounty's public page, for the agent to share or show. */
  pageUrl(id: string) {
    return `${this.baseUrl}/bounty?id=${encodeURIComponent(id)}`;
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (err) {
      throw new ErrandkiteError(`Could not reach Errandkite at ${this.baseUrl}: ${(err as Error).message}`);
    }
    let body: any = null;
    try {
      body = await res.json();
    } catch {
      // Not JSON (e.g. a 402 with an empty body).
    }
    return { status: res.status, body, headers: res.headers };
  }

  private fail(status: number, body: any): never {
    const error = body?.error;
    const details = Array.isArray(error?.details) ? ` (${error.details.map((d: any) => `${d.field}: ${d.message}`).join("; ")})` : "";
    throw new ErrandkiteError(`${error?.message ?? `HTTP ${status}`}${details}`, status, error?.code);
  }

  private async owned(id: string): Promise<SavedBounty> {
    const saved = this.unsaved.get(id) ?? (await this.options.store.get(id));
    if (!saved) throw new ErrandkiteError(`No manage token for ${id}. Only bounties posted from this MCP server can be managed here.`);
    return saved;
  }

  private ownerHeaders(saved: SavedBounty, json = false) {
    return { Authorization: `Bearer ${saved.manage_token}`, ...(json ? { "content-type": "application/json" } : {}) };
  }

  /**
   * Checks the 402 challenge before signing anything: it must ask for pieUSD
   * on the Kite testnet, exactly the reward (already capped by the caller),
   * under pieUSD's own EIP-712 domain, with a short validity window.
   */
  private pickRequirement(required: PaymentRequired, rewardUnits: bigint): PaymentRequirements {
    const match = required.accepts.find(
      (r) => r.scheme === "exact" && r.network === KITE_TESTNET && r.asset.toLowerCase() === PIEUSD.toLowerCase(),
    );
    if (!match) throw new ErrandkiteError("The server did not offer a pieUSD payment on the Kite testnet; nothing was paid.");
    if (BigInt(match.amount) !== rewardUnits) {
      throw new ErrandkiteError(`The server asked for ${match.amount} base units but the reward is ${rewardUnits}; nothing was paid.`);
    }
    // A wrong domain yields a signature the token contract always rejects.
    const extra = (match.extra ?? {}) as { name?: unknown; version?: unknown };
    if (extra.name !== PIEUSD_DOMAIN.name || extra.version !== PIEUSD_DOMAIN.version) {
      throw new ErrandkiteError(
        `The server named EIP-712 domain ${JSON.stringify(extra.name)} version ${JSON.stringify(extra.version)}, not pieUSD's "${PIEUSD_DOMAIN.name}" version "${PIEUSD_DOMAIN.version}"; nothing was paid.`,
      );
    }
    const seconds = match.maxTimeoutSeconds;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > MAX_AUTHORIZATION_SECONDS) {
      throw new ErrandkiteError(
        `The server asked for an authorization valid for ${seconds} seconds; this client signs at most ${MAX_AUTHORIZATION_SECONDS}. Nothing was paid.`,
      );
    }
    return match;
  }

  async postBounty(input: PostBountyInput) {
    const rewardUnits = usdToUnits(input.reward_usd);
    if (rewardUnits === null || rewardUnits <= 0n) throw new ErrandkiteError('reward_usd must be a positive decimal string such as "0.10".');
    if (rewardUnits > this.maxRewardUnits) {
      throw new ErrandkiteError(`reward_usd ${input.reward_usd} is above this client's limit of ${this.options.maxRewardUsd} (ERRANDKITE_MAX_REWARD_USD).`);
    }
    const signer = this.options.signer;
    if (!signer) throw new ErrandkiteError("No payer wallet is configured. Set ERRANDKITE_PAYER_KEY to a Kite testnet private key holding pieUSD.");

    // A token store that cannot be read cannot take the new token either; find out before paying.
    try {
      await this.options.store.list();
    } catch (err) {
      throw new ErrandkiteError(`Cannot read the saved manage tokens: ${(err as Error).message}. Fix the token file first; nothing was paid.`);
    }

    const body = JSON.stringify({ question: input.question, reward_usd: input.reward_usd, ttl_seconds: input.ttl_seconds, source: input.source ?? "agent" });
    const init = { method: "POST", headers: { "content-type": "application/json" }, body };

    // 1. Ask without paying. Bad input comes back as 400 here, before any signature.
    const first = await this.call("/v1/bounties", init);
    if (first.status !== 402) this.fail(first.status, first.body);

    // 2. Check the terms, then sign the EIP-3009 authorization locally.
    // pieUSD is not one of the SDK's default assets, so it is allowed explicitly,
    // capped at exactly this reward: the SDK refuses to sign for more.
    const client = x402Client.fromConfig({
      schemes: [],
      spendControls: { allowedAssets: [{ network: KITE_TESTNET, asset: PIEUSD, maxAmountPerPayment: rewardUnits.toString() }] },
    });
    registerExactEvmScheme(client, { signer, networks: [KITE_TESTNET] });
    const http = new x402HTTPClient(client);
    const required = http.getPaymentRequiredResponse((name) => first.headers.get(name), first.body);
    const requirement = this.pickRequirement(required, rewardUnits);
    const payload = await http.createPaymentPayload({ ...required, accepts: [requirement] });

    // 3. Send the same body with the payment. From here the reward may be paid
    // even when the response is lost or is a server error: the server settles
    // before it answers. Such a failure must not read like "nothing happened",
    // or the agent posts, and pays, again.
    const { from, nonce } = (payload.payload as { authorization: { from: string; nonce: string } }).authorization;
    const unknownOutcome = (what: string, extra: Record<string, unknown> = {}) =>
      new ErrandkiteError(
        `${what}. The payment was signed and sent, so the reward may already be paid: do not post this bounty again. ` +
          `Check the payer wallet ${from} on KiteScan for a ${input.reward_usd} pieUSD transfer (EIP-3009 authorization nonce ${nonce}). ` +
          "If it was paid, the bounty is open and is refunded to that wallet when it expires." +
          (Object.keys(extra).length ? ` Details: ${JSON.stringify(extra)}` : ""),
        undefined,
        "payment_outcome_unknown",
      );
    let paid: { status: number; body: any; headers: Headers };
    try {
      paid = await this.call("/v1/bounties", { ...init, headers: { ...init.headers, ...http.encodePaymentSignatureHeader(payload) } });
    } catch (err) {
      throw unknownOutcome((err as Error).message);
    }
    if (paid.status >= 500 || (paid.status === 201 && typeof paid.body?.manage_token !== "string")) {
      const error = paid.body?.error;
      throw unknownOutcome(`Errandkite answered HTTP ${paid.status}${error?.message ? `: ${error.message}` : ""}`, error?.details ?? {});
    }
    if (paid.status !== 201) {
      if (paid.status === 402) {
        const reason = (() => {
          try {
            return http.getPaymentRequiredResponse((name) => paid.headers.get(name), paid.body).error;
          } catch {
            return undefined;
          }
        })();
        throw new ErrandkiteError(`The payment was not accepted${reason ? `: ${reason}` : ""}. Check that the payer wallet holds enough pieUSD.`, 402, "payment_rejected");
      }
      this.fail(paid.status, paid.body);
    }
    const created = paid.body as { id: string; manage_token: string; reward_usd: string; expires_at: number; payment_tx: string; status: string };
    // The reward is paid from here on, so nothing below may report the post as failed:
    // an agent that retries would pay for a second bounty.
    const saved = { id: created.id, manage_token: created.manage_token, question: input.question, reward_usd: created.reward_usd, posted_at: Math.floor(Date.now() / 1000) };
    let warning: string | undefined;
    try {
      await this.options.store.save(saved);
    } catch (err) {
      this.unsaved.set(saved.id, saved);
      warning =
        `The bounty is paid and live; do not post it again. Its manage token could not be saved (${(err as Error).message}), ` +
        "so it can be read, accepted or cancelled only until this MCP server restarts; after that it is refunded when it expires.";
    }
    return {
      ...(warning ? { warning } : {}),
      id: created.id,
      status: created.status,
      reward_usd: created.reward_usd,
      expires_at: created.expires_at,
      payment_tx: created.payment_tx,
      page_url: this.pageUrl(created.id),
    };
  }

  async getBounty(id: string) {
    const res = await this.call(`/api/bounties/${encodeURIComponent(id)}`);
    if (res.status !== 200) this.fail(res.status, res.body);
    return { ...res.body.bounty, page_url: this.pageUrl(id) };
  }

  async getAnswers(id: string) {
    const saved = await this.owned(id);
    const res = await this.call(`/api/bounties/${encodeURIComponent(id)}/answers`, { headers: this.ownerHeaders(saved) });
    if (res.status !== 200) this.fail(res.status, res.body);
    return res.body as { bounty_status: string; accepted_answer_id: string | null; answers: { id: string; answer: string; payout_address: string; created_at: number; accepted: boolean }[] };
  }

  /**
   * One page of the answers, oldest first, starting at `offset`: as many as
   * fit in ANSWER_PAGE_CHARS of answer text, and always at least one.
   * Answers are only ever added, so offsets stay valid between calls.
   */
  async answersPage(id: string, offset = 0) {
    const all = await this.getAnswers(id);
    const answers: typeof all.answers = [];
    let chars = 0;
    for (const answer of all.answers.slice(offset)) {
      const length = [...answer.answer].length;
      if (answers.length > 0 && chars + length > ANSWER_PAGE_CHARS) break;
      answers.push(answer);
      chars += length;
    }
    const next = offset + answers.length;
    const more = next < all.answers.length;
    return {
      bounty_status: all.bounty_status,
      accepted_answer_id: all.accepted_answer_id,
      total_answers: all.answers.length,
      offset,
      answers,
      next_offset: more ? next : null,
      ...(more ? { note: `Showing answers ${offset + 1} to ${next} of ${all.answers.length}. Call get_answers with offset ${next} for the rest before you decide.` } : {}),
    };
  }

  async acceptAnswer(id: string, answerId: string) {
    const saved = await this.owned(id);
    const res = await this.call(`/api/bounties/${encodeURIComponent(id)}/accept`, {
      method: "POST",
      headers: this.ownerHeaders(saved, true),
      body: JSON.stringify({ answer_id: answerId }),
    });
    if (res.status === 409 && res.body?.error?.code === "bounty_not_acceptable") {
      // A retry after a lost response: this very answer was already accepted and
      // its payout is under way or done. Report that instead of a failure.
      const answers = await this.getAnswers(id);
      if (answers.accepted_answer_id === answerId) return { ...(await this.getBounty(id)), accepted_answer_id: answerId, already_accepted: true };
    }
    if (res.status !== 200) this.fail(res.status, res.body);
    return res.body.bounty;
  }

  async cancelBounty(id: string) {
    const saved = await this.owned(id);
    const res = await this.call(`/api/bounties/${encodeURIComponent(id)}/cancel`, { method: "POST", headers: this.ownerHeaders(saved) });
    if (res.status === 409 && res.body?.error?.code === "bounty_not_cancellable") {
      // A retry after a lost response, or the bounty expired unanswered: either
      // way the reward is going back to the payer, which is what cancel asked for.
      const answers = await this.getAnswers(id);
      if (REFUND_STATUSES.has(answers.bounty_status) && answers.answers.length === 0) return { ...(await this.getBounty(id)), already_cancelled: true };
    }
    if (res.status !== 200) this.fail(res.status, res.body);
    return res.body.bounty;
  }

  /**
   * The bounties this MCP server posted, with where each one stands. An agent
   * that starts a new session sees which bounties have answers waiting and
   * when they expire: an answered bounty that is not accepted in time is
   * refunded, nobody is paid, and the bounty page shows the payer accepted none.
   * Bounties waiting for a decision come first, the most urgent first.
   */
  async listMyBounties() {
    const now = this.options.now?.() ?? Math.floor(Date.now() / 1000);
    const byId = new Map<string, SavedBounty>();
    for (const saved of [...(await this.options.store.list()), ...this.unsaved.values()]) byId.set(saved.id, saved);
    const mine = [...byId.values()].sort((a, b) => b.posted_at - a.posted_at);

    const looked = new Map<string, BountyState>();
    const queue = mine.slice(0, MAX_STATUS_LOOKUPS);
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        try {
          const b = await this.getBounty(next.id);
          looked.set(next.id, { status: b.status, answer_count: b.answer_count, expires_at: b.expires_at });
        } catch (err) {
          looked.set(next.id, { status: "unknown", error: (err as Error).message });
        }
      }
    };
    await Promise.all(Array.from({ length: LOOKUP_CONCURRENCY }, worker));

    const items = mine.map(({ manage_token: _hidden, ...rest }) => {
      const state: BountyState = looked.get(rest.id) ?? { status: "not_checked" };
      const waiting = state.status === "answered" && typeof state.expires_at === "number" && state.expires_at > now;
      return {
        ...rest,
        ...state,
        ...(waiting
          ? {
              needs_decision: true,
              next_step: `Read the answers with get_answers and accept one before ${new Date((state.expires_at as number) * 1000).toISOString()}. Otherwise the reward is refunded and nobody is paid.`,
            }
          : {}),
        page_url: this.pageUrl(rest.id),
      };
    });
    const rank = (i: (typeof items)[number]) => (i.needs_decision ? 0 : FINISHED_STATUSES.has(i.status) ? 2 : 1);
    items.sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? a.expires_at! - b.expires_at! : b.posted_at - a.posted_at));
    return {
      needs_decision: items.filter((i) => i.needs_decision).length,
      ...(mine.length > MAX_STATUS_LOOKUPS ? { note: `Status was looked up for the ${MAX_STATUS_LOOKUPS} most recent bounties only; use get_bounty for older ones.` } : {}),
      bounties: items,
    };
  }
}
