/**
 * RP6 timeout through the plugin: `fakesReportTimeoutMs` bounds the report
 * read in `afterEach`. The report request goes to a real server that accepts
 * the connection and never answers, so only the timeout ends the hook.
 * Run only as a child process by `src/__tests__/fakes-report-plugins.test.ts`.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "vitest";
import { pluginUnderTest } from "./shared.js";

const hung = createServer(() => {
  // Accept the request and never answer.
});
await new Promise<void>((ready) => hung.listen(0, "127.0.0.1", ready));
hung.unref();
const hungUrl = `http://127.0.0.1:${(hung.address() as AddressInfo).port}`;

// Send the report request to the server that never answers; keep its signal.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const href = input instanceof Request ? input.url : String(input);
  const at = href.indexOf("/__aimock/mcp/fakes/report");
  if (at < 0) return realFetch(input, init);
  const started = Date.now();
  init?.signal?.addEventListener("abort", () => {
    console.log(`REPORT_ABORTED_AFTER_MS=${Date.now() - started}`);
  });
  return realFetch(`${hungUrl}${href.slice(at)}`, init);
};

const useAimock = await pluginUnderTest();
const mock = useAimock({ fakesReport: "fail", fakesReportTimeoutMs: 200, patchEnv: false });

describe("report", () => {
  it("hangs", () => {
    mock().fakesFor("timeout.case.ts › report › hangs");
  });
});
