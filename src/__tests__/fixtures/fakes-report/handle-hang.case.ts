/**
 * RP6 timeout through the handle: `fakesReportTimeoutMs` bounds
 * `mock().fakesReport()`. The report request goes to a real server that
 * accepts the connection and never answers. `fakesReport: "off"`, so only the
 * handle reads the report. Run only as a child process by
 * `src/__tests__/fakes-report-plugins.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { hangReportRequests, pluginUnderTest } from "./shared.js";

await hangReportRequests();
const useAimock = await pluginUnderTest();
const mock = useAimock({ fakesReport: "off", fakesReportTimeoutMs: 200, patchEnv: false });

describe("handle", () => {
  it("fakesReport rejects after the configured timeout", async () => {
    const started = Date.now();
    await expect(mock().fakesReport("handle-hang.case.ts › handle")).rejects.toThrow(
      /aimock fakes report: no response from http:\/\/127\.0\.0\.1:\d+ within 200ms/,
    );
    console.log(`HANDLE_REJECTED_AFTER_MS=${Date.now() - started}`);
  });
});
