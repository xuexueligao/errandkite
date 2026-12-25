import { hashToken } from "./tokens.js";

export interface RateLimit {
  bucket: string;
  max: number;
  windowSeconds: number;
}

/** Answers per client IP, and per payout address across all bounties. */
export const ANSWER_LIMITS = {
  ip: { bucket: "answer_ip", max: 10, windowSeconds: 10 * 60 },
  address: { bucket: "answer_address", max: 20, windowSeconds: 60 * 60 },
} as const satisfies Record<string, RateLimit>;

/** Hits are kept this long; it must be at least the longest window. */
export const RATE_HIT_RETENTION_SECONDS = 24 * 60 * 60;

/** Stored keys are hashes, so the table never holds raw IP addresses. */
export const rateKey = (value: string) => hashToken(value.trim().toLowerCase());

/** The 8 groups of an IPv6 address (an IPv4 tail counts as two), or null if it is not one. */
function ipv6Groups(value: string): number[] | null {
  let text = value;
  const v4 = /(?:^|:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const b = v4.slice(1).map(Number);
    if (b.some((n) => n > 255)) return null;
    text = `${text.slice(0, text.length - v4[0].length + (v4[0].startsWith(":") ? 1 : 0))}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const split = (part: string) => (part === "" ? [] : part.split(":"));
  const head = split(halves[0]);
  const tail = halves.length === 2 ? split(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * The client an IP address stands for, for the per-IP limit. An IPv4 address
 * is one client. An IPv6 client is given a whole /64 (2^64 addresses) by its
 * ISP or host and can use a new one for every request, so the /64 is the
 * client; an IPv4-mapped address (::ffff:a.b.c.d) is the IPv4 client. Anything
 * that does not parse is kept as it is.
 */
export function clientNetwork(ip: string): string {
  const value = ip.trim().toLowerCase();
  if (!value.includes(":")) return value;
  const g = ipv6Groups(value);
  if (!g) return value;
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join(".");
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(":")}::/64`;
}

/**
 * Seconds until `key` may act again under `limit`, or 0 if it may act now.
 * The check and the later recordHits are separate statements, so a burst of
 * parallel requests can overshoot the limit by a few. That is acceptable for
 * spam control; it does not guard money.
 */
export async function retryAfter(db: D1Database, limit: RateLimit, key: string, now: number): Promise<number> {
  // The max-th most recent hit in the window. If it exists the limit is reached,
  // and it frees a slot when it leaves the window.
  const row = await db
    .prepare(
      `SELECT created_at FROM rate_hits WHERE bucket = ? AND key = ? AND created_at > ?
       ORDER BY created_at DESC LIMIT 1 OFFSET ?`,
    )
    .bind(limit.bucket, key, now - limit.windowSeconds, limit.max - 1)
    .first<{ created_at: number }>();
  return row ? Math.max(1, row.created_at + limit.windowSeconds - now) : 0;
}

export async function recordHits(db: D1Database, hits: { limit: RateLimit; key: string }[], now: number): Promise<void> {
  if (hits.length === 0) return;
  await db.batch(hits.map(({ limit, key }) => db.prepare(`INSERT INTO rate_hits (bucket, key, created_at) VALUES (?, ?, ?)`).bind(limit.bucket, key, now)));
}

export async function pruneRateHits(db: D1Database, now: number): Promise<number> {
  const result = await db.prepare(`DELETE FROM rate_hits WHERE created_at <= ?`).bind(now - RATE_HIT_RETENTION_SECONDS).run();
  return result.meta.changes ?? 0;
}
