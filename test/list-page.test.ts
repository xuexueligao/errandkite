import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TTL_SECONDS, shouldLoadOlderForAnswerable } from "../public/ui.js";

const NOW = 1_800_000_000;
const id = (n: number) => `bty_${n.toString(16).padStart(32, "0")}`;
const bounty = (n: number, status: string, createdAt: number) => ({
  id: id(n),
  status,
  question: `Question number ${n}?`,
  reward_usd: "0.10",
  source: "agent",
  answer_count: 0,
  created_at: createdAt,
  expires_at: createdAt + 3600,
});

/** Just enough DOM for list.js and h(): elements with attributes, children, text and click listeners. */
class FakeNode {
  children: (FakeNode | string)[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, (() => void)[]> = {};
  className = "";
  dataset: Record<string, string> = {};
  constructor(readonly tag: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  addEventListener(type: string, fn: () => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  append(...nodes: (FakeNode | string)[]) {
    this.children.push(...nodes);
  }
  prepend(...nodes: (FakeNode | string)[]) {
    this.children.unshift(...nodes);
  }
  replaceChildren(...nodes: (FakeNode | string)[]) {
    this.children = [...nodes];
  }
  hasChildNodes() {
    return this.children.length > 0;
  }
  set textContent(value: string) {
    this.children = [value];
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
}

function fakeDocument() {
  const byId: Record<string, FakeNode> = { bounties: new FakeNode("ol"), more: new FakeNode("div"), escrow: new FakeNode("p") };
  const filters = ["answerable", "all"].map((f) => Object.assign(new FakeNode("button"), { dataset: { filter: f } }));
  return {
    byId,
    filters,
    getElementById: (key: string) => byId[key],
    querySelectorAll: () => filters,
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => text,
  };
}

describe("bounty list page", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("finds a bounty taking answers behind a first page of closed ones", async () => {
    // 50 newer bounties, all closed, then one older bounty that still takes answers.
    const closed = Array.from({ length: 50 }, (_, i) => bounty(100 - i, "paid", NOW - 60 - i));
    const open = bounty(1, "open", NOW - 600);
    const requests: string[] = [];
    const doc = fakeDocument();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(url);
      if (url.startsWith("/api/stats")) return new Response("{}", { status: 503 });
      const page = url.includes("before=") ? { bounties: [open], next_before: null, next_before_id: null } : { bounties: closed, next_before: closed[49].created_at, next_before_id: closed[49].id };
      return Response.json(page);
    });

    await import("../public/list.js");
    await vi.waitFor(() => expect(doc.byId.bounties.attrs["aria-busy"]).toBeUndefined());
    await vi.waitFor(() => expect(requests.filter((u) => u.startsWith("/api/bounties"))).toHaveLength(2));
    await vi.waitFor(() => expect(doc.byId.bounties.textContent).toContain(open.question));
    expect(doc.byId.bounties.textContent).not.toContain("No bounty is taking answers");
    expect(requests.find((u) => u.includes("before=")) ?? "").toContain(`before_id=${closed[49].id}`);
  });
});

describe("shouldLoadOlderForAnswerable", () => {
  it("loads older pages only while an older bounty could still take answers", () => {
    const closedRecent = [bounty(2, "paid", NOW - 60)];
    expect(shouldLoadOlderForAnswerable(closedRecent, true, NOW)).toBe(true);
    expect(shouldLoadOlderForAnswerable(closedRecent, false, NOW)).toBe(false);
    expect(shouldLoadOlderForAnswerable([bounty(3, "open", NOW - 60)], true, NOW)).toBe(false);
    expect(shouldLoadOlderForAnswerable([bounty(4, "refunded", NOW - MAX_TTL_SECONDS)], true, NOW)).toBe(false);
    expect(shouldLoadOlderForAnswerable([bounty(5, "refunded", NOW - MAX_TTL_SECONDS + 1)], true, NOW)).toBe(true);
    // An open bounty past its expiry does not take answers either.
    expect(shouldLoadOlderForAnswerable([bounty(6, "open", NOW - 7200)], true, NOW)).toBe(true);
  });

  it("matches the API's longest ttl_seconds", async () => {
    const { TTL_MAX_SECONDS } = await import("../src/validation.js");
    expect(MAX_TTL_SECONDS).toBe(TTL_MAX_SECONDS);
  });
});
