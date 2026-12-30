import { describe, expect, it, vi } from "vitest";

import { parseEntries, renderIssue, selectNew } from "../../scripts/changelog-radar.js";

const TODAY = "2026-12-30";

// Same layout as https://developers.openai.com/api/docs/changelog.md
const page = (entries: string): string =>
  `# Updates\n\n## What's new\n\n### Try chat\n\nNot an entry.\n\n## Changelog\n\n${entries}`;

const DECEMBER = page(`### December, 2026

#### Dec 21

Feature · Model: gpt-x · API: v1/responses

[GPT X](https://example.com/gpt-x) is available.

#### Dec 15

Update

Deprecated \`whisper-1\`. It will shut down on February 26, 2027.

### December, 2025

#### Dec 19

Feature

Old audio entry.
`);

describe("changelog radar", () => {
  it("dates entries by their headings, never by dates in their text", () => {
    expect(parseEntries(DECEMBER, TODAY).map((e) => [e.date, e.title])).toEqual([
      ["2026-12-21", "GPT X is available."],
      ["2026-12-15", "Deprecated whisper-1. It will shut down on February 26, 2027."],
      ["2025-12-19", "Old audio entry."],
    ]);
  });

  it("ignores an entry whose own date is in the future", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const dates = parseEntries(DECEMBER, "2026-12-20").map((e) => e.date);
    expect(dates).toEqual(["2026-12-15", "2025-12-19"]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it.each([
    ["a page without the changelog section", "<html><h2>Changelog</h2></html>"],
    ["an empty changelog", page("")],
    ["an unknown entry heading", page("### December, 2026\n\n#### 21st of December\n\nx\n")],
    ["an impossible date", page("### February, 2026\n\n#### Feb 31\n\nx\n")],
    ["an unknown month heading", page("### Latest\n\n#### Dec 21\n\nx\n")],
  ])("throws on %s", (_name, markdown) => {
    expect(() => parseEntries(markdown, TODAY)).toThrow();
  });

  it("reports each entry in the window once", () => {
    const entries = parseEntries(DECEMBER, TODAY);
    const first = selectNew(entries, "2026-12-14", "");
    expect(first.map((e) => e.date)).toEqual(["2026-12-21", "2026-12-15"]);

    const issue = renderIssue(first, "2026-12-14");
    expect(selectNew(entries, "2026-12-14", issue)).toEqual([]);

    // A later entry on an already reported date is still new.
    const added = DECEMBER.replace("#### Dec 21", "#### Dec 21\n\nFeature\n\nNew chat API.\n\n$&");
    const second = selectNew(parseEntries(added, TODAY), "2026-12-14", issue);
    expect(second.map((e) => e.title)).toEqual(["New chat API."]);
  });

  it("keeps untrusted page text inside one table cell", () => {
    const hostile = page(
      "### December, 2026\n\n#### Dec 21\n\nFeature\n\nchat ` | @someone <!-- x --> \\` [a](javascript:x)\n",
    );
    const row = renderIssue(parseEntries(hostile, TODAY), "2026-12-14")
      .split("\n")
      .find((l) => l.startsWith("| 2026"));
    expect(row).toBe("| 2026-12-21 | `chat @someone <!-- x --> a` | chat |");
  });
});
