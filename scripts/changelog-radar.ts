/// <reference types="node" />

/**
 * Changelog Radar
 *
 * Reads the OpenAI API changelog, picks the recent entries relevant to aimock's
 * provider surface, and writes a GitHub issue body for the ones not yet reported.
 *
 * There is no cursor. Every run looks at the last LOOKBACK_DAYS days and skips
 * entries whose marker is already in an issue this job opened, so the issues
 * themselves are the memory: nothing can be evicted, and an entry whose issue
 * was never created is simply picked up again by the next run.
 *
 * Usage:
 *   npx tsx scripts/changelog-radar.ts <reported-issues-file> <issue-body-file>
 *
 * <reported-issues-file> holds the bodies of the issues opened so far.
 * <issue-body-file> is written, and `count`/`since` are set in $GITHUB_OUTPUT,
 * only when there is something new. Exits 1 if the changelog cannot be read.
 */

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CHANGELOG_PAGE = "https://developers.openai.com/api/docs/changelog";
// The page's official Markdown version; entry dates are headings there.
const CHANGELOG_URL = process.env.CHANGELOG_URL ?? `${CHANGELOG_PAGE}.md`;
const LOOKBACK_DAYS = 14;
const TITLE_LENGTH = 160;

const SURFACE_KEYWORDS = [
  "realtime",
  "chat",
  "completions",
  "embeddings",
  "responses",
  "audio",
  "speech",
  "transcription",
  "images",
  "moderation",
  "model",
  "deprecat",
  "breaking",
  "websocket",
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ChangelogEntry {
  date: string;
  title: string;
  keywords: string[];
  marker: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toDate(year: string, month: string, day: string): string | null {
  const parsed = new Date(Date.UTC(Number(year), MONTHS.indexOf(month), Number(day)));
  const iso = parsed.toISOString().slice(0, 10);
  return iso.endsWith(`-${day.padStart(2, "0")}`) ? iso : null;
}

/** Page text is untrusted: keep link text only, and nothing that can leave a code span or table cell. */
function plainText(markdown: string): string {
  return markdown
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`|\\]/g, "")
    .replace(/[\s\p{C}]+/gu, " ")
    .trim();
}

function toEntry(date: string, lines: string[]): ChangelogEntry {
  // First paragraph is "Feature · Model: … · API: …"; the text follows it.
  const paragraphs = lines
    .join("\n")
    .split(/\n\s*\n/)
    .map(plainText)
    .filter(Boolean);
  const text = paragraphs.join(" ");
  const title = Array.from(paragraphs[1] ?? paragraphs[0] ?? "(no text)")
    .slice(0, TITLE_LENGTH)
    .join("");
  const hash = createHash("sha256").update(title).digest("hex").slice(0, 16);
  return {
    date,
    title,
    keywords: SURFACE_KEYWORDS.filter((kw) => text.toLowerCase().includes(kw)),
    marker: `<!-- changelog-radar:${date}:${hash} -->`,
  };
}

/**
 * Parse the "## Changelog" section, where entries sit under `### December, 2026`
 * and `#### Dec 21` headings. Only those headings date an entry: dates inside
 * the text (model shutdown dates, for example) do not. Throws when the layout
 * is not the expected one, so that a changed page cannot look like "no news".
 */
export function parseEntries(markdown: string, today: string): ChangelogEntry[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => /^## Changelog\s*$/.test(l));
  if (start === -1) throw new Error('No "## Changelog" section — page format may have changed');

  const entries: ChangelogEntry[] = [];
  let year: string | null = null;
  let date: string | null = null;
  let body: string[] = [];
  let inFence = false;

  const flush = (): void => {
    if (date && date > today) console.warn(`Ignoring entry with future date ${date}`);
    else if (date) entries.push(toEntry(date, body));
    date = null;
    body = [];
  };

  for (const line of lines.slice(start + 1)) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence || !/^#{2,4} /.test(line)) {
      body.push(line);
      continue;
    }
    flush();
    if (line.startsWith("## ")) break;
    if (line.startsWith("### ")) {
      year = /^### [A-Z][a-z]+,? (\d{4})\s*$/.exec(line)?.[1] ?? null;
      if (!year) throw new Error(`Unrecognized month heading: ${JSON.stringify(line)}`);
      continue;
    }
    const day = /^#### ([A-Z][a-z]{2}) (\d{1,2})\s*$/.exec(line);
    date = year && day && MONTHS.includes(day[1]!) ? toDate(year, day[1]!, day[2]!) : null;
    if (!date) throw new Error(`Unrecognized entry heading: ${JSON.stringify(line)}`);
  }
  flush();

  if (entries.length === 0) throw new Error("No changelog entries parsed");
  return entries;
}

/** Relevant entries inside the look-back window that no earlier issue contains. */
export function selectNew(
  entries: ChangelogEntry[],
  since: string,
  reported: string,
): ChangelogEntry[] {
  return entries.filter(
    (e) => e.date >= since && e.keywords.length > 0 && !reported.includes(e.marker),
  );
}

export function renderIssue(entries: ChangelogEntry[], since: string): string {
  return [
    `The changelog radar found **${entries.length}** API changelog entries since ${since} that may affect aimock's provider surface.`,
    "",
    "| Date | Entry | Keywords |",
    "|------|-------|----------|",
    ...entries.map((e) => `| ${e.date} | \`${e.title}\` | ${e.keywords.join(", ")} |`),
    "",
    "**Action required:** Review these entries for new models, endpoints, deprecations, or breaking changes that may need aimock updates.",
    "",
    `Source: ${CHANGELOG_PAGE}`,
    "",
    "<!-- The markers below stop these entries from being reported again. -->",
    ...entries.map((e) => e.marker),
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const [reportedFile, bodyFile] = process.argv.slice(2);
  if (!reportedFile || !bodyFile) {
    throw new Error("Usage: changelog-radar.ts <reported-issues-file> <issue-body-file>");
  }
  const reported = readFileSync(reportedFile, "utf-8");

  const resp = await fetch(CHANGELOG_URL, {
    headers: { "User-Agent": "aimock-changelog-radar/1.0" },
  });
  if (!resp.ok) throw new Error(`Changelog fetch failed: ${resp.status} ${resp.statusText}`);

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const since = new Date(now - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);

  const entries = parseEntries(await resp.text(), today);
  const fresh = selectNew(entries, since, reported);
  console.log(
    `Parsed ${entries.length} entries, newest ${entries[0]!.date}; ${fresh.length} unreported since ${since}.`,
  );
  if (fresh.length === 0) return;

  for (const e of fresh) console.log(`  ${e.date} ${e.title}`);
  writeFileSync(bodyFile, renderIssue(fresh, since), "utf-8");
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `count=${fresh.length}\nsince=${since}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error("Changelog radar failed:", err);
    process.exit(1);
  });
}
