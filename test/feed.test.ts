import { describe, expect, it } from "vitest";
import { makeApp, paymentHeaderFor, postJson } from "./helpers.js";

type App = ReturnType<typeof makeApp>;
const BOB = "0x0000000000000000000000000000000000000b0b";

async function post(app: App, question: string, ttl_seconds = 3600) {
  const body = { question, reward_usd: "0.25", ttl_seconds };
  const challenge = await app.request("/v1/bounties", postJson(body));
  const res = await app.request("/v1/bounties", postJson(body, { "PAYMENT-SIGNATURE": paymentHeaderFor(challenge.headers.get("PAYMENT-REQUIRED")!) }));
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; manage_token: string };
}

async function feed(app: App) {
  const res = await app.request("https://errandkite.example/feed.xml");
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toBe("application/atom+xml; charset=utf-8");
  return res.text();
}

const entries = (xml: string) => [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);

describe("GET /feed.xml", () => {
  it("lists the bounties taking answers, newest first, linked to their pages", async () => {
    const app = makeApp({ clock: { now: 1_800_000_000 } });
    const older = await post(app, "Does example.com load on a phone in Brazil?");
    app.clock.now += 10;
    const newer = await post(app, "Which of these two logos reads better at 16 px?");
    await app.request(`/api/bounties/${older.id}/answers`, postJson({ answer: "Yes, in about 2 s.", payout_address: BOB }));

    const xml = await feed(app);
    const [first, second] = entries(xml);
    expect(entries(xml)).toHaveLength(2);
    expect(first).toContain(`<link rel="alternate" type="text/html" href="https://errandkite.example/bounty?id=${newer.id}"/>`);
    expect(first).toContain("<title>Which of these two logos reads better at 16 px?</title>");
    expect(first).toContain("0.25 pieUSD reward · closes 2027-01-15T09:00:10Z · 0 answers so far");
    expect(first).toContain("<published>2027-01-15T08:00:10Z</published>");
    expect(second).toContain(`<id>https://errandkite.example/bounty?id=${older.id}</id>`);
    expect(second).toContain("1 answer so far");
    expect(xml).toContain("<updated>2027-01-15T08:00:10Z</updated>");
    expect(xml).toContain('<link rel="self" type="application/atom+xml" href="https://errandkite.example/feed.xml"/>');
  });

  it("leaves out bounties that no longer take answers", async () => {
    const app = makeApp({ clock: { now: 1_800_000_000 } });
    const cancelled = await post(app, "Is this bounty cancelled before anyone answers?");
    await app.request(`/api/bounties/${cancelled.id}/cancel`, postJson({}, { Authorization: `Bearer ${cancelled.manage_token}` }));
    await post(app, "Does this short bounty expire before the feed is read?", 600);
    app.clock.now += 600; // past expiry, before the cron has refunded it
    const open = await post(app, "Is this one still taking answers right now?", 3600);

    const list = entries(await feed(app));
    expect(list).toHaveLength(1);
    expect(list[0]).toContain(open.id);
  });

  it("writes stranger text as XML text, without characters XML cannot hold", async () => {
    const app = makeApp();
    const question = `Does <b>this</b> & "that" render? ${"long ".repeat(30)}\u0007end`;
    await post(app, question);
    const [entry] = entries(await feed(app));
    expect(entry).toContain("Does &lt;b&gt;this&lt;/b&gt; &amp; &quot;that&quot; render?");
    expect(entry).not.toContain("<b>");
    expect(entry).not.toContain("\u0007");
    const title = /<title>(.*)<\/title>/.exec(entry)![1];
    expect([...title.replace(/&\w+;/g, "x")].length).toBeLessThanOrEqual(80);
    expect(title.endsWith("…")).toBe(true);
    expect(entry).toContain("long end</summary>");
  });

  it("is a valid empty feed when nothing takes answers", async () => {
    const xml = await feed(makeApp({ clock: { now: 1_800_000_000 } }));
    expect(entries(xml)).toEqual([]);
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="utf-8"\?>\n<feed xmlns="http:\/\/www.w3.org\/2005\/Atom">/);
    expect(xml).toContain("<updated>2027-01-15T08:00:00Z</updated>");
  });
});
