import { describe, expect, it } from "vitest";
import type { SavedBounty } from "../mcp/client.ts";
import { FileTokenStore, type TokenFs } from "../mcp/token-store.ts";

/** In-memory files. Every operation yields first, like real disk I/O, so parallel saves interleave. */
class FakeFs implements TokenFs {
  files = new Map<string, string>();
  writes: string[] = [];
  failNextWrite = false;
  private tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

  async readFile(path: string) {
    await this.tick();
    const data = this.files.get(path);
    if (data === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return data;
  }
  async writeFile(path: string, data: string) {
    await this.tick();
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    }
    this.writes.push(path);
    this.files.set(path, data);
  }
  async rename(from: string, to: string) {
    await this.tick();
    const data = this.files.get(from);
    if (data === undefined) throw Object.assign(new Error(`ENOENT: ${from}`), { code: "ENOENT" });
    this.files.delete(from);
    this.files.set(to, data);
  }
  async mkdir() {
    await this.tick();
  }
  async chmod() {
    await this.tick();
  }
}

const PATH = "/home/agent/.errandkite/tokens.json";

const bounty = (n: number): SavedBounty => ({
  id: `bty_${n.toString(16).padStart(32, "0")}`,
  manage_token: `mt_${n.toString(16).padStart(64, "0")}`,
  question: `Question number ${n}?`,
  reward_usd: "0.10",
  posted_at: 1_700_000_000 + n,
});

describe("MCP manage-token file", () => {
  it("keeps every token when an agent posts several bounties in parallel", async () => {
    const fs = new FakeFs();
    const store = new FileTokenStore(PATH, fs);
    const posted = [1, 2, 3, 4, 5].map(bounty);
    await Promise.all(posted.map((b) => store.save(b)));

    for (const b of posted) expect((await store.get(b.id))?.manage_token).toBe(b.manage_token);
    expect((await store.list()).map((b) => b.id)).toEqual([...posted].reverse().map((b) => b.id));
    // A fresh store (a restarted MCP server) reads the same five from disk.
    expect(await new FileTokenStore(PATH, fs).list()).toHaveLength(5);
  });

  it("writes through a unique temp file and leaves none behind", async () => {
    const fs = new FakeFs();
    const store = new FileTokenStore(PATH, fs);
    await Promise.all([1, 2].map((n) => store.save(bounty(n))));
    expect(new Set(fs.writes).size).toBe(2);
    for (const tmp of fs.writes) expect(tmp).toMatch(/^\/home\/agent\/\.errandkite\/tokens\.json\..+\.tmp$/);
    expect([...fs.files.keys()]).toEqual([PATH]);
  });

  it("a failed save is reported and does not block or lose later saves", async () => {
    const fs = new FakeFs();
    const store = new FileTokenStore(PATH, fs);
    await store.save(bounty(1));
    fs.failNextWrite = true;
    const results = await Promise.allSettled([store.save(bounty(2)), store.save(bounty(3))]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
    expect((await store.list()).map((b) => b.id)).toEqual([bounty(3).id, bounty(1).id]);
  });

  it("reads see a save that is still being written", async () => {
    const fs = new FakeFs();
    const store = new FileTokenStore(PATH, fs);
    const saving = store.save(bounty(7));
    expect((await store.get(bounty(7).id))?.manage_token).toBe(bounty(7).manage_token);
    await saving;
  });

  it("starts empty when the file does not exist, and surfaces other read errors", async () => {
    const fs = new FakeFs();
    expect(await new FileTokenStore(PATH, fs).list()).toEqual([]);
    fs.files.set(PATH, "{not json");
    await expect(new FileTokenStore(PATH, fs).list()).rejects.toThrow();
  });
});
