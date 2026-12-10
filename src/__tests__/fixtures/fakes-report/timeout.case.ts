/**
 * RP6 timeout through the plugin: `fakesReportTimeoutMs` bounds the report
 * read in `afterEach`. The report request goes to a real server that accepts
 * the connection and never answers, so only the timeout ends the hook.
 * Run only as a child process by `src/__tests__/fakes-report-plugins.test.ts`.
 */
import { describe, it } from "vitest";
import { hangReportRequests, pluginUnderTest } from "./shared.js";

await hangReportRequests();
const useAimock = await pluginUnderTest();
const mock = useAimock({ fakesReport: "fail", fakesReportTimeoutMs: 200, patchEnv: false });

describe("report", () => {
  it("hangs", () => {
    mock().fakesFor("timeout.case.ts › report › hangs");
  });
});
