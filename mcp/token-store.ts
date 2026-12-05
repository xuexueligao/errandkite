import type { SavedBounty, TokenStore } from "./client.ts";

/** The few file operations the store needs; node:fs/promises in production, a fake in tests. */
export interface TokenFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string, options: { mode: number }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<unknown>;
  chmod(path: string, mode: number): Promise<void>;
}

const parentDir = (path: string) => path.replace(/[\\/][^\\/]*$/, "") || path;

/**
 * Manage tokens on disk, readable only by the current user where the OS supports it.
 *
 * Each save reads the whole file, adds one bounty and writes it back. Saves are
 * queued so they run one at a time: an agent may post several bounties in
 * parallel, and two overlapping read-modify-writes would each write back a copy
 * without the other's bounty. A lost manage token means the bounty can no longer
 * be accepted or cancelled, so its reward waits for the expiry refund.
 */
export class FileTokenStore implements TokenStore {
  private readonly path: string;
  private readonly fs: TokenFs;
  private queue: Promise<void> = Promise.resolve();

  constructor(path: string, fs: TokenFs) {
    this.path = path;
    this.fs = fs;
  }

  private async read(): Promise<Record<string, SavedBounty>> {
    try {
      return JSON.parse(await this.fs.readFile(this.path, "utf8"));
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return {};
      throw err;
    }
  }

  async get(id: string) {
    await this.queue;
    return (await this.read())[id];
  }

  async list() {
    await this.queue;
    return Object.values(await this.read()).sort((a, b) => b.posted_at - a.posted_at);
  }

  save(bounty: SavedBounty): Promise<void> {
    const run = this.queue.then(() => this.write(bounty));
    // A failed save is reported to its caller and does not block later saves.
    this.queue = run.catch(() => {});
    return run;
  }

  private async write(bounty: SavedBounty) {
    const all = await this.read();
    all[bounty.id] = bounty;
    await this.fs.mkdir(parentDir(this.path), { recursive: true });
    // A unique temp name, so a second Errandkite MCP process sharing the file never writes into our temp file.
    const tmp = `${this.path}.${crypto.randomUUID()}.tmp`;
    await this.fs.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    await this.fs.rename(tmp, this.path);
    await this.fs.chmod(this.path, 0o600).catch(() => {});
  }
}
