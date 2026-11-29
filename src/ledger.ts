import type { BountyStatus } from "./db.js";

/** Statuses whose reward is still in the platform wallet. */
const HELD: readonly BountyStatus[] = ["open", "answered", "accepting", "refunding"];

/**
 * The escrow books, from the database. All amounts are pieUSD base units.
 * Every bounty in these statuses was paid for, so by construction
 * held = received - paidOut - refunded. What can actually go wrong is the
 * wallet holding less than `held`; checkEscrow compares the two.
 */
export interface EscrowLedger {
  received: bigint;
  paidOut: bigint;
  refunded: bigint;
  held: bigint;
  /** Part of `held` whose payout or refund is signed and may already be mined. */
  inFlight: bigint;
}

export async function escrowLedger(db: D1Database): Promise<EscrowLedger> {
  // Summed here with bigint: 18-decimal amounts overflow SQLite integers after ~9 pieUSD.
  const { results } = await db
    .prepare(
      `SELECT status, reward_units, transfer_tx FROM bounties
       WHERE status IN ('open', 'answered', 'accepting', 'paid', 'refunding', 'refunded')`,
    )
    .all<{ status: BountyStatus; reward_units: string; transfer_tx: string | null }>();
  const ledger: EscrowLedger = { received: 0n, paidOut: 0n, refunded: 0n, held: 0n, inFlight: 0n };
  for (const row of results) {
    const units = BigInt(row.reward_units);
    ledger.received += units;
    if (row.status === "paid") ledger.paidOut += units;
    else if (row.status === "refunded") ledger.refunded += units;
    if (HELD.includes(row.status)) {
      ledger.held += units;
      if (row.transfer_tx) ledger.inFlight += units;
    }
  }
  return ledger;
}

/**
 * - ok: the wallet holds at least everything owed
 * - settling: short only by transfers that are signed and may already be mined
 *   but not yet recorded; the cron job will catch up
 * - short: money is missing; needs an operator
 * - unknown: the wallet balance could not be read
 */
export type EscrowStatus = "ok" | "settling" | "short" | "unknown";

export function checkEscrow(ledger: EscrowLedger, walletUnits: bigint | null): EscrowStatus {
  if (walletUnits === null) return "unknown";
  if (walletUnits >= ledger.held) return "ok";
  if (walletUnits >= ledger.held - ledger.inFlight) return "settling";
  return "short";
}

/** Below this much native KITE the wallet may not afford gas for payouts and refunds. */
export const LOW_GAS_WEI = 10n ** 16n; // 0.01 KITE

/**
 * A bounty row is written as pending_payment while its x402 payment settles
 * (the challenge allows 120 s). One still pending after this long means the
 * request died between settlement and the final update: the payment may have
 * landed in the wallet with no open bounty to show for it. Only an operator
 * can tell (by looking for the payer's transfer on KiteScan), so these are
 * reported, never changed automatically.
 */
export const PENDING_PAYMENT_GRACE_SECONDS = 600;

/** How many stale pending_payment rows there are, with up to 20 ids for the log. */
export async function stalePendingPayments(db: D1Database, now: number): Promise<{ count: number; ids: string[] }> {
  const cutoff = now - PENDING_PAYMENT_GRACE_SECONDS;
  const [count, ids] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS n FROM bounties WHERE status = 'pending_payment' AND created_at <= ?`).bind(cutoff),
    db.prepare(`SELECT id FROM bounties WHERE status = 'pending_payment' AND created_at <= ? ORDER BY created_at ASC LIMIT 20`).bind(cutoff),
  ]);
  return { count: (count.results[0] as { n: number }).n, ids: (ids.results as { id: string }[]).map((r) => r.id) };
}

/**
 * What the wallet holds beyond everything owed, or null if the balance is unknown.
 * Normally zero. Above zero, a payment settled without an open bounty
 * (see PENDING_PAYMENT_GRACE_SECONDS, or a settlement reported as failed that
 * landed anyway), or someone sent pieUSD to the wallet directly.
 */
export function escrowSurplus(ledger: EscrowLedger, walletUnits: bigint | null): bigint | null {
  if (walletUnits === null) return null;
  return walletUnits > ledger.held ? walletUnits - ledger.held : 0n;
}
