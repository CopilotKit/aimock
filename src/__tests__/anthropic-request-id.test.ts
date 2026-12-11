import { describe, expect, it } from "vitest";
import type * as http from "node:http";
import { writeApiKeyHttpRejection } from "../api-key-auth.js";

/** Live Anthropic ids are `req_` plus 24 base62 characters, e.g. req_011CSHoEeqs5C35K2UUqR7Fy. */
const LIVE_REQUEST_ID = /^req_[A-Za-z0-9]{24}$/;

function rejectAnthropic(): { header: unknown; body: unknown } {
  let header: unknown;
  let body = "";
  const res = {
    writeHead: (_status: number, headers: Record<string, unknown>) => {
      header = headers["request-id"];
    },
    end: (chunk: string) => {
      body = chunk;
    },
  } as unknown as http.ServerResponse;
  writeApiKeyHttpRejection(res, () => {}, "/v1/messages", "native", "missing");
  return { header, body: (JSON.parse(body) as { request_id?: unknown }).request_id };
}

describe("Anthropic native auth request id", () => {
  it("mints live-format base62 ids, the same in header and body", () => {
    const seen = new Set<unknown>();
    for (let i = 0; i < 10_000; i++) {
      const { header, body } = rejectAnthropic();
      expect(body).toBe(header);
      if (typeof header !== "string" || !LIVE_REQUEST_ID.test(header))
        expect.fail(`request id ${String(header)} is not req_ plus 24 base62 characters`);
      seen.add(header);
    }
    expect(seen.size).toBe(10_000);
  });
});
