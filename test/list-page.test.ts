import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

  it("asks the server for bounties taking answers in one request, and for all of them on All bounties", async () => {
    const open = bounty(1, "open", NOW - 600);
    const closed = Array.from({ length: 50 }, (_, i) => bounty(100 - i, "paid", NOW - 60 - i));
    const requests: string[] = [];
    const doc = fakeDocument();
    vi.stubGlobal("document", doc);
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(url);
      if (url.startsWith("/api/stats")) return new Response("{}", { status: 503 });
      const answerable = new URLSearchParams(url.split("?")[1]).get("answerable") === "1";
      return Response.json(answerable ? { bounties: [open], next_before: null, next_before_id: null } : { bounties: [...closed, open], next_before: null, next_before_id: null });
    });

    vi.resetModules();
    await import("../public/list.js");
    await vi.waitFor(() => expect(doc.byId.bounties.textContent).toContain(open.question));
    const listRequests = () => requests.filter((u) => u.startsWith("/api/bounties"));
    expect(listRequests()).toHaveLength(1);
    expect(listRequests()[0]).toContain("answerable=1");
    expect(doc.byId.bounties.textContent).not.toContain(closed[0].question);

    doc.filters[1].listeners.click[0]();
    await vi.waitFor(() => expect(doc.byId.bounties.textContent).toContain(closed[0].question));
    expect(listRequests()).toHaveLength(2);
    expect(listRequests()[1]).not.toContain("answerable");
  });

  it("says nothing takes answers when the server finds none, and drops a reply meant for the other view", async () => {
    const doc = fakeDocument();
    vi.stubGlobal("document", doc);
    let releaseFirst: (r: Response) => void = () => {};
    let calls = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.startsWith("/api/stats")) return new Response("{}", { status: 503 });
      calls++;
      // The first (answerable) reply arrives only after the user has switched to All and back.
      if (calls === 1) return new Promise<Response>((resolve) => { releaseFirst = resolve; });
      const answerable = url.includes("answerable=1");
      return Response.json({ bounties: answerable ? [] : [bounty(7, "paid", NOW - 60)], next_before: null, next_before_id: null });
    });

    vi.resetModules();
    await import("../public/list.js");
    await vi.waitFor(() => expect(calls).toBe(1));
    doc.filters[1].listeners.click[0]();
    doc.filters[0].listeners.click[0]();
    await vi.waitFor(() => expect(doc.byId.bounties.textContent).toContain("No bounty is taking answers right now"));
    releaseFirst(Response.json({ bounties: [bounty(8, "open", NOW - 60)], next_before: null, next_before_id: null }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(doc.byId.bounties.textContent).toContain("No bounty is taking answers right now");
    expect(doc.byId.bounties.textContent).not.toContain("Question number 8?");
  });
});
