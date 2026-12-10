import { describe, it, expect } from "vitest";
import { isUnsafeUpstreamPath, resolveUpstreamUrl, UnsafeUpstreamPathError } from "../url.js";

describe("resolveUpstreamUrl", () => {
  it("preserves base path prefix", () => {
    expect(resolveUpstreamUrl("https://openrouter.ai/api", "/v1/chat/completions").href).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
  });

  it("works with root-path providers", () => {
    expect(resolveUpstreamUrl("https://api.openai.com", "/v1/chat/completions").href).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
  });

  it("handles trailing slash on base", () => {
    expect(resolveUpstreamUrl("https://openrouter.ai/api/", "/v1/messages").href).toBe(
      "https://openrouter.ai/api/v1/messages",
    );
  });

  it("handles no leading slash on pathname", () => {
    expect(resolveUpstreamUrl("https://api.anthropic.com", "v1/messages").href).toBe(
      "https://api.anthropic.com/v1/messages",
    );
  });

  it("handles both trailing and no leading slash", () => {
    expect(resolveUpstreamUrl("https://openrouter.ai/api/", "v1/embeddings").href).toBe(
      "https://openrouter.ai/api/v1/embeddings",
    );
  });
});

describe("resolveUpstreamUrl origin pin", () => {
  const base = "https://api.openai.com";
  const hijacks = [
    "/https://evil.example/v1/chat/completions",
    "/http:evil.example/v1/chat/completions",
    "https://evil.example/v1",
    "///evil.example/v1/chat/completions",
    "//evil.example/v1",
    "/\\\\evil.example/v1",
    "/\\/evil.example/v1",
    "\\\\evil.example/v1",
    "/%2F%2Fevil.example/v1",
    "/%2f%2fevil.example/v1",
    "/%5C%5Cevil.example/v1",
    "/%5c/evil.example/v1",
    "/%252F%252Fevil.example/v1",
    "/https%3A%2F%2Fevil.example/v1",
    "/\thttps://evil.example/v1",
    "/ //evil.example/v1",
    "/javascript:alert(1)",
  ];

  it.each(hijacks)("rejects %s", (path) => {
    expect(isUnsafeUpstreamPath(path)).toBe(true);
    expect(() => resolveUpstreamUrl(base, path)).toThrow(UnsafeUpstreamPathError);
  });

  it.each([
    "/v1/chat/completions",
    "/v1beta/models/gemini-2.0-flash:generateContent?alt=sse",
    "/api/v3/contents/generations/tasks/abc%2Fdef",
    "/fal-ai/flux/dev/requests/r1/status",
    "/v1/chat/completions?next=https://example.com",
  ])("keeps %s on the configured origin", (path) => {
    expect(isUnsafeUpstreamPath(path)).toBe(false);
    expect(resolveUpstreamUrl("https://openrouter.ai/api", path).origin).toBe(
      "https://openrouter.ai",
    );
  });
});

describe("resolveUpstreamUrl base-path pin", () => {
  it.each([
    ["https://api.openai.com", "/v1/..//evil.example/v1/chat/completions"],
    ["https://api.openai.com", "/v1/%2e%2e//evil.example/v1/chat/completions"],
    ["https://api.openai.com", "/././/evil.example/v1"],
    ["https://gw.example/openai", "/../anthropic/v1/messages"],
    ["https://gw.example/openai", "/v1/../../anthropic/v1/messages"],
    ["https://gw.example/openai/", "/%2e%2e/anthropic/v1/messages"],
    ["https://gw.example/openai", "/.%2e/anthropic/v1/messages"],
  ])("rejects a path that leaves the base path: %s + %s", (base, path) => {
    expect(() => resolveUpstreamUrl(base, path)).toThrow(UnsafeUpstreamPathError);
  });

  it.each([
    [
      "https://gw.example/openai",
      "/v1/chat/completions",
      "https://gw.example/openai/v1/chat/completions",
    ],
    [
      "https://gw.example/openai",
      "/v1/x/../chat/completions",
      "https://gw.example/openai/v1/chat/completions",
    ],
    [
      "https://api.openai.com",
      "/v1/./chat/completions",
      "https://api.openai.com/v1/chat/completions",
    ],
    ["https://api.openai.com", "/", "https://api.openai.com/"],
    ["https://api.openai.com", "/v1/models/a..b", "https://api.openai.com/v1/models/a..b"],
  ])("keeps a path inside the base path: %s + %s", (base, path, expected) => {
    expect(resolveUpstreamUrl(base, path).href).toBe(expected);
  });
});

describe("isUnsafeUpstreamPath decode depth", () => {
  // "/" percent-encoded n times: %2F, %252F, %25252F, ...
  const encodeSlash = (n: number): string => "%" + "25".repeat(n - 1) + "2F";

  it.each([5, 6, 8])("fails closed on a path still changing after decoding (%i encodings)", (n) => {
    const path = `/${encodeSlash(n)}${encodeSlash(n)}evil.example/v1`;
    expect(isUnsafeUpstreamPath(path)).toBe(true);
    expect(() => resolveUpstreamUrl("https://api.openai.com", path)).toThrow(
      UnsafeUpstreamPathError,
    );
  });

  it.each(["/v1/files/a%2520b", "/v1/files/100%25", "/v1/files/%zz-not-an-escape"])(
    "still allows a path that becomes stable: %s",
    (path) => {
      expect(isUnsafeUpstreamPath(path)).toBe(false);
    },
  );
});

describe("UnsafeUpstreamPathError messages", () => {
  it("never echo a host from the request path", () => {
    const vectors = [
      "/https://evil.example/v1",
      "/v1/..//evil.example/v1",
      `/${"%" + "25".repeat(6) + "2F"}evil.example/v1`,
    ];
    for (const path of vectors) {
      try {
        resolveUpstreamUrl("https://api.openai.com", path);
        expect.unreachable(`expected ${path} to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(UnsafeUpstreamPathError);
        expect((err as Error).message).not.toContain("evil.example");
        expect((err as Error).message).not.toContain("api.openai.com");
      }
    }
  });
});
