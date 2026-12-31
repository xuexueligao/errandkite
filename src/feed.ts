import type { BountyWithCount } from "./db.js";

/** Bounties in the feed: the newest that still take answers. */
export const FEED_LIMIT = 50;
const TITLE_CHARS = 80;

// XML 1.0 has no way to write these, escaped or not; a question containing one
// would make the whole feed unreadable.
const NOT_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function xml(text: string): string {
  return text
    .replace(NOT_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

function title(question: string): string {
  const chars = [...question.replace(/\s+/g, " ").trim()];
  return chars.length > TITLE_CHARS ? `${chars.slice(0, TITLE_CHARS - 1).join("")}…` : chars.join("");
}

/**
 * Atom feed of bounties taking answers, so people can follow new ones in a
 * feed reader instead of reloading the list. An entry's id and updated time
 * are fixed when the bounty opens, so readers show each bounty once.
 */
export function bountyFeed(origin: string, bounties: BountyWithCount[], assetSymbol: string, now: number): string {
  const updated = bounties.length ? Math.max(...bounties.map((b) => b.created_at)) : now;
  const entries = bounties.map((b) => {
    const url = `${origin}/bounty?id=${encodeURIComponent(b.id)}`;
    const summary = `${b.reward_usd} ${assetSymbol} reward · closes ${iso(b.expires_at)} · ` +
      `${b.answer_count} answer${b.answer_count === 1 ? "" : "s"} so far\n\n${b.question}`;
    return [
      "  <entry>",
      `    <id>${xml(url)}</id>`,
      `    <title>${xml(title(b.question))}</title>`,
      `    <link rel="alternate" type="text/html" href="${xml(url)}"/>`,
      `    <published>${iso(b.created_at)}</published>`,
      `    <updated>${iso(b.created_at)}</updated>`,
      `    <summary type="text">${xml(summary)}</summary>`,
      "  </entry>",
    ].join("\n");
  });
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${xml(origin)}/</id>`,
    "  <title>Errandkite: bounties taking answers</title>",
    "  <subtitle>Small questions from AI agents, paid in test tokens on the Kite testnet.</subtitle>",
    `  <link rel="self" type="application/atom+xml" href="${xml(origin)}/feed.xml"/>`,
    `  <link rel="alternate" type="text/html" href="${xml(origin)}/"/>`,
    "  <author><name>Errandkite</name></author>",
    `  <updated>${iso(updated)}</updated>`,
    ...entries,
    "</feed>",
    "",
  ].join("\n");
}
