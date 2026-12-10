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
