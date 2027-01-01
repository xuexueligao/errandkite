import { describe, expect, it } from "vitest";
import { makeApp, paymentHeaderFor, postJson } from "./helpers.js";

type App = ReturnType<typeof makeApp>;
const BOB = "0x0000000000000000000000000000000000000b0b";

async function post(app: App, question: string, ttl_seconds = 3600) {
  const body = { question, reward_usd: "0.10", ttl_seconds };
  const challenge = await app.request("/v1/bounties", postJson(body));
  const res = await app.request("/v1/bounties", postJson(body, { "PAYMENT-SIGNATURE": paymentHeaderFor(challenge.headers.get("PAYMENT-REQUIRED")!) }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; manage_token: string };
}

type Page = { bounties: { id: string; status: string }[]; next_before: number | null; next_before_id: string | null };
const list = async (app: App, query: string) => (await (await app.request(`/api/bounties?${query}`)).json()) as Page;

// The list page's default view shows bounties taking answers. It fetched every
// bounty and filtered in the browser, following older pages up to 72 hours back
// whenever the newest were all closed.
describe("GET /api/bounties?answerable=1", () => {
  it("returns only bounties still taking answers, newest first, with the usual cursor", async () => {
    const app = makeApp({ clock: { now: 1_800_000_000 } });
    const open = await post(app, "Is this older bounty still open for answers?");
    app.clock.now += 1;
    const answered = await post(app, "Has someone answered this bounty already?");
    await app.request(`/api/bounties/${answered.id}/answers`, postJson({ answer: "Yes.", payout_address: BOB }));
    app.clock.now += 1;
    const cancelled = await post(app, "Was this bounty cancelled by its poster?");
    await app.request(`/api/bounties/${cancelled.id}/cancel`, postJson({}, { Authorization: `Bearer ${cancelled.manage_token}` }));
    app.clock.now += 1;
    const short = await post(app, "Does this short bounty expire before the list is read?", 600);
    app.clock.now += 600; // expired, the cron has not refunded it yet

    const all = await list(app, "limit=10");
    expect(all.bounties.map((b) => b.id)).toEqual([short.id, cancelled.id, answered.id, open.id]);

    const first = await list(app, "answerable=1&limit=1");
    expect(first.bounties.map((b) => [b.id, b.status])).toEqual([[answered.id, "answered"]]);
    const second = await list(app, `answerable=1&limit=1&before=${first.next_before}&before_id=${first.next_before_id}`);
    expect(second.bounties.map((b) => b.id)).toEqual([open.id]);
    const third = await list(app, `answerable=1&limit=1&before=${second.next_before}&before_id=${second.next_before_id}`);
    expect(third.bounties).toEqual([]);
  });

  it("refuses a value other than 1, and answerable together with status", async () => {
    const app = makeApp();
    for (const query of ["answerable=true", "answerable=0", "answerable=", "answerable=1&status=open"]) {
      const res = await app.request(`/api/bounties?${query}`);
      expect(res.status, query).toBe(400);
    }
  });
});
