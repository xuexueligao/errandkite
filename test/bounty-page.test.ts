import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const NOW = 1_800_000_000;
const ID = `bty_${"a".repeat(32)}`;
const ADDRESS = "0x00000000000000000000000000000000000b0b0b";
const OTHER = "0x00000000000000000000000000000000000c0c0c";
const bounty = { id: ID, status: "open", question: "Does example.com load on a phone in Brazil?", reward_usd: "0.10", source: "agent", answer_count: 0, payer_record: null, created_at: NOW - 60, expires_at: NOW + 3600 };

/** Just enough DOM for bounty.js and h(). */
class FakeNode {
  children: (FakeNode | string)[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  className = "";
  value = "";
  disabled = false;
  constructor(readonly tag: string) {}
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  addEventListener(type: string, fn: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(fn);
  }
  append(...nodes: (FakeNode | string)[]) {
    this.children.push(...nodes);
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
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join(" ");
  }
  find(tag: string): FakeNode | undefined {
    for (const c of this.children) {
      if (typeof c === "string") continue;
      if (c.tag === tag) return c;
      const inner = c.find(tag);
      if (inner) return inner;
    }
    return undefined;
  }
}

type Reply = () => Response | Promise<Response>;

/** Loads bounty.js with a fake page. Each POST takes the next reply in `posts`. */
async function openPage(posts: Reply[]) {
  const byId: Record<string, FakeNode> = { bounty: new FakeNode("div"), answer: new FakeNode("section") };
  vi.stubGlobal("document", { title: "", getElementById: (k: string) => byId[k], createElement: (t: string) => new FakeNode(t), createTextNode: (t: string) => t });
  vi.stubGlobal("location", { search: `?id=${ID}` });
  let loads = 0;
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return posts.shift()!();
    loads++;
    return Response.json({ bounty });
  });
  vi.resetModules();
  await import("../public/bounty.js");
  const answer = byId.answer;
  await vi.waitFor(() => expect(answer.find("form")).toBeDefined());
  const send = async (payout: string) => {
    const form = answer.find("form")!;
    answer.find("textarea")!.value = "Yes, it loads in 3 s on 4G.";
    answer.find("input")!.value = payout;
    await Promise.all(form.listeners.submit.map((fn) => fn({ preventDefault() {} })));
  };
  // A sent answer reloads the bounty; let that finish before the page is torn down.
  const settled = async (expectedLoads: number) => {
    await vi.waitFor(() => expect(loads).toBe(expectedLoads));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { answer, send, settled };
}

const lost: Reply = () => {
  throw new TypeError("Failed to fetch");
};
describe("bounty page after expiry", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("says the bounty expired and will be refunded while the API still reports it answered", async () => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
    const byId: Record<string, FakeNode> = { bounty: new FakeNode("div"), answer: new FakeNode("section") };
    vi.stubGlobal("document", { title: "", getElementById: (k: string) => byId[k], createElement: (t: string) => new FakeNode(t), createTextNode: (t: string) => t });
    vi.stubGlobal("location", { search: `?id=${ID}` });
    vi.stubGlobal("fetch", async () => Response.json({ bounty: { ...bounty, status: "answered", answer_count: 2, expires_at: NOW - 120 } }));
    vi.resetModules();
    await import("../public/bounty.js");
    await vi.waitFor(() => expect(byId.answer.textContent).not.toBe(""));
    expect(byId.bounty.textContent).toContain("Expired");
    expect(byId.bounty.textContent).not.toContain("Answered");
    expect(byId.answer.textContent).toMatch(/expired without an accepted answer.*refunded/);
    expect(byId.answer.find("form")).toBeUndefined();
  });
});

const duplicate: Reply = () => Response.json({ error: { code: "duplicate_answer", message: "This address already answered this bounty." } }, { status: 409 });

describe("bounty page answer form", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // The server saves the answer, then the response is lost on the way back.
  it("does not claim a lost send was not saved, and shows a resend refused as duplicate as sent", async () => {
    const { answer, send, settled } = await openPage([lost, duplicate]);
    await send(ADDRESS);
    expect(answer.textContent).not.toMatch(/was not sent/);
    expect(answer.textContent).toMatch(/not clear whether your answer arrived/);

    await send(ADDRESS.toUpperCase().replace("0X", "0x"));
    expect(answer.textContent).toContain("Answer sent");
    expect(answer.textContent).toMatch(/first try had arrived/);
    expect(answer.textContent).not.toContain("This address already answered");
    await settled(2);
  });

  it("still reports a duplicate when nothing was lost before", async () => {
    const { answer, send } = await openPage([duplicate]);
    await send(ADDRESS);
    expect(answer.textContent).toContain("This address already answered this bounty.");
    expect(answer.textContent).not.toContain("Answer sent");
  });

  it("still reports a duplicate for an address other than the lost send's", async () => {
    const { answer, send } = await openPage([lost, duplicate]);
    await send(ADDRESS);
    await send(OTHER);
    expect(answer.textContent).toContain("This address already answered this bounty.");
    expect(answer.textContent).not.toContain("Answer sent");
  });
});
