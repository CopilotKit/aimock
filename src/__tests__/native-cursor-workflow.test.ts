import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import fixture from "./fixtures/native-cursor-policy.json" with { type: "json" };

type Evidence = typeof fixture;
const root = resolve(__dirname, "../..");
const tsx = pathToFileURL(createRequire(join(root, "package.json")).resolve("tsx")).href;
const workflow = readFileSync(join(root, ".github/workflows/test-drift.yml"), "utf8");
const gateBody = workflow.match(
  /cat > "\$DELTA_FILE" <<'DELTAGATE'\n([\s\S]*?)^\s*DELTAGATE\s*$/m,
)?.[1];
if (!gateBody) throw new Error("Native workflow gate is missing");
// The gate runs from a temp dir, so its repo-relative imports become absolute.
const rootUrl = pathToFileURL(root).href;
const gate = gateBody.replace(/^ {10}/gm, "").replace(/(from ")\.\//g, `$1${rootUrl}/`);
const cursorError = {
  status: 400,
  body: {
    type: "error",
    error: {
      type: "invalid_request_error",
      message: "Model with id aimock-nonexistent-model not found",
    },
  },
};

const geminiPermissionDenied = {
  status: 403,
  body: {
    error: {
      code: 403,
      message: "Permission denied on the service.",
      status: "PERMISSION_DENIED",
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: "ACCESS_DENIED",
          domain: "googleapis.com",
          metadata: { service: "generativelanguage.googleapis.com" },
        },
        {
          "@type": "type.googleapis.com/google.rpc.LocalizedMessage",
          locale: "en-US",
          message: "Permission denied on the service.",
        },
      ],
    },
  },
};
/** aimock's native 401; request_id is the fresh request-id header value. */
const anthropicAuth = (requestId: string) => ({
  status: 401,
  body: {
    type: "error",
    error: { type: "authentication_error", message: "Invalid API key" },
    request_id: requestId,
  },
});
const missingVersionTitle =
  "Anthropic vendor missing-version (intentional default divergence) comparison";

/** Historical receipts remain the base control; head gets the new local response. */
function evidence(legacy = false): Evidence {
  const data = structuredClone(fixture);
  if (legacy) return data;
  for (const direction of ["after", "before"]) {
    const id = `anthropic-${direction}-unknown`;
    const vendor = data.observations.observations.find((row) => row.caseId === `vendor:${id}`)!;
    vendor.actual = structuredClone(cursorError);
    const local = data.observations.observations.find((row) => row.caseId === `local:${id}`)!;
    local.actual = structuredClone(cursorError);
    local.expected = structuredClone(cursorError);
    const comparison = data.invocation.drift.assertions.find(
      (row) => row.title === `${id} comparison`,
    )!;
    comparison.status = "passed";
    // Passing vendor comparisons emit no report entry, even though the full
    // receipt comparison retains the one missing-request_id warning.
    data.report.entries = data.report.entries.filter(
      (row) => row.scenario !== `Native catalog comparison ${id}`,
    );
  }
  const rows = data.observations.observations;
  const row = (caseId: string) => rows.find((value) => value.caseId === caseId)!;
  const assertion = (title: string) =>
    data.invocation.drift.assertions.find((value) => value.title === title)!;
  // Native auth bodies now match the vendor, so these comparisons pass and
  // emit no report entry (receipts as emitted by the drift tests at head).
  const localAuth = anthropicAuth("req_sanitizedLocalAuthId0001");
  Object.assign(row("local:anthropic-count-auth"), {
    expected: structuredClone(localAuth),
    actual: structuredClone(localAuth),
  });
  row("vendor:anthropic-auth").actual = anthropicAuth("req_sanitizedLocalAuthId0002");
  assertion("Anthropic vendor auth comparison").status = "passed";
  Object.assign(row("local:gemini-count-auth"), {
    expected: structuredClone(geminiPermissionDenied),
    actual: structuredClone(geminiPermissionDenied),
  });
  row("vendor:gemini-auth").actual = structuredClone(geminiPermissionDenied);
  assertion("vendor unauthenticated comparison").status = "passed";
  // A vendor matching the documented missing-version contract passes too.
  assertion(missingVersionTitle).status = "passed";
  data.report.entries = data.report.entries.filter(
    (entry) =>
      ![
        "Anthropic vendor auth",
        "inbound policy divergence",
        "intentional default divergence",
      ].includes(entry.scenario),
  );
  return data;
}

/** Current head receipts with only the historical empty-page cursor receipts. */
function legacyCursorAtHead(): Evidence {
  const data = evidence();
  for (const direction of ["after", "before"]) {
    const id = `anthropic-${direction}-unknown`;
    const rows = data.observations.observations;
    for (const caseId of [`vendor:${id}`, `local:${id}`]) {
      const index = rows.findIndex((row) => row.caseId === caseId);
      rows[index] = structuredClone(
        fixture.observations.observations.find((row) => row.caseId === caseId)!,
      );
    }
    data.invocation.drift.assertions.find((row) => row.title === `${id} comparison`)!.status =
      "failed";
    data.report.entries.push(
      structuredClone(
        fixture.report.entries.find((row) => row.scenario === `Native catalog comparison ${id}`)!,
      ),
    );
  }
  return data;
}

/** Execute the actual workflow CLI with receipts, report, and collector sidecar. */
function runGate(data: Evidence, mode = "scheduled") {
  const dir = mkdtempSync(join(tmpdir(), "aimock-cursor-gate-"));
  const script = join(dir, "native-cursor-gate.mts");
  try {
    mkdirSync(join(dir, "evidence"));
    writeFileSync(join(dir, "report.json"), JSON.stringify(data.report));
    writeFileSync(join(dir, "observations.json"), JSON.stringify(data.observations));
    writeFileSync(join(dir, "evidence", "invocation.json"), JSON.stringify(data.invocation));
    writeFileSync(join(dir, "drift-report-base.json"), JSON.stringify(evidence(true).report));
    writeFileSync(join(dir, "drift-report-head.json"), JSON.stringify(data.report));
    writeFileSync(join(dir, "drift-observations-head.json"), JSON.stringify(data.observations));
    writeFileSync(script, gate);
    const env = { ...process.env };
    for (const key of ["ANTHROPIC_API_KEY", "BASE_RUN_ID"]) delete env[key];
    const result = spawnSync(process.execPath, ["--import", tsx, script], {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...env,
        ...(mode === "delta" ? { ANTHROPIC_API_KEY: "local-gate-selection-only" } : {}),
        NATIVE_DISPOSITION_MODE: mode,
        NATIVE_RAW_EXIT_CODE: "2",
        NATIVE_REPORT_PATH: join(dir, "report.json"),
        NATIVE_OBSERVATIONS_PATH: join(dir, "observations.json"),
        NATIVE_EVIDENCE_DIR: join(dir, "evidence"),
      },
    });
    expect(result.error).toBeUndefined();
    return {
      status: result.status,
      disposition:
        mode !== "delta" && result.stdout
          ? (JSON.parse(result.stdout) as { effectiveExit: number })
          : undefined,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("accepts native 400 cursor behavior and the exact bound request_id warning at head", () => {
  const result = runGate(evidence());
  expect(result.stderr).toBe("");
  expect(result.disposition?.effectiveExit).toBe(0);
});

it("accepts exact historical empty-page cursor policy only when grading cached base evidence", () => {
  const result = runGate(evidence(true), "cache");
  expect(result.status, result.stderr).toBe(0);
  expect(result.disposition?.effectiveExit).toBe(0);
});

it("rejects historical empty-page policy at scheduled head", () => {
  const result = runGate(legacyCursorAtHead());
  expect(result.disposition?.effectiveExit).toBe(1);
  expect(result.stderr).toContain("Unbound retained-policy assertion: anthropic-after-unknown");
});

it("accepts current cursor behavior in cached base evidence too", () => {
  const result = runGate(evidence(), "cache");
  expect(result.status, result.stderr).toBe(0);
  expect(result.disposition?.effectiveExit).toBe(0);
});

it.each(["after", "before"])(
  "rejects mutated %s cursor receipts, assertions, and complete diffs",
  (direction) => {
    const id = `anthropic-${direction}-unknown`;
    const mutations: Array<[string, (data: Evidence) => void]> = [
      [
        "wrong status",
        (data) => {
          data.observations.observations.find(
            (row) => row.caseId === `vendor:${id}`,
          )!.actual.status = 200;
        },
      ],
      [
        "wrong local body",
        (data) => {
          const row = data.observations.observations.find((row) => row.caseId === `vendor:${id}`)!;
          row.actual = {
            status: 400,
            body: {
              type: "error",
              error: { type: "invalid_request_error", message: "wrong message" },
            },
          };
        },
      ],
      [
        "wrong vendor body",
        (data) => {
          const row = data.observations.observations.find((row) => row.caseId === `vendor:${id}`)!;
          row.expected.status = 401;
        },
      ],
      [
        "local contract mismatch",
        (data) => {
          data.observations.observations.find(
            (row) => row.caseId === `local:${id}`,
          )!.actual.status = 200;
        },
      ],
      [
        "failed comparison",
        (data) => {
          data.invocation.drift.assertions.find((row) => row.title === `${id} comparison`)!.status =
            "failed";
        },
      ],
      [
        "missing comparison",
        (data) => {
          data.invocation.drift.assertions = data.invocation.drift.assertions.filter(
            (row) => row.title !== `${id} comparison`,
          );
        },
      ],
      [
        "duplicate receipt",
        (data) => {
          data.observations.observations.push(
            structuredClone(
              data.observations.observations.find((row) => row.caseId === `vendor:${id}`)!,
            ),
          );
        },
      ],
      [
        "wrong severity",
        (data) => {
          data.report.entries.find(
            (row) => row.scenario === `Native catalog comparison ${id}`,
          )!.diffs[0].severity = "critical";
        },
      ],
      [
        "wrong path",
        (data) => {
          data.report.entries.find(
            (row) => row.scenario === `Native catalog comparison ${id}`,
          )!.diffs[0].path = "error.type";
        },
      ],
      [
        "missing diff",
        (data) => {
          data.report.entries.find(
            (row) => row.scenario === `Native catalog comparison ${id}`,
          )!.diffs = [];
        },
      ],
      [
        "extra diff",
        (data) => {
          const entry = data.report.entries.find(
            (row) => row.scenario === `Native catalog comparison ${id}`,
          )!;
          entry.diffs.push(structuredClone(entry.diffs[0]));
        },
      ],
      [
        "extra diff metadata",
        (data) => {
          Object.assign(
            data.report.entries.find((row) => row.scenario === `Native catalog comparison ${id}`)!
              .diffs[0],
            { ignored: true },
          );
        },
      ],
    ];
    for (const [name, mutate] of mutations) {
      const data = evidence();
      if (
        [
          "wrong severity",
          "wrong path",
          "missing diff",
          "extra diff",
          "extra diff metadata",
        ].includes(name)
      ) {
        const entry = structuredClone(
          fixture.report.entries.find((row) => row.scenario === `Native catalog comparison ${id}`)!,
        );
        entry.diffs = [entry.diffs[2]];
        data.report.entries.push(entry);
      }
      mutate(data);
      const result = runGate(data);
      expect(result.disposition?.effectiveExit, name).toBe(1);
    }
  },
  30_000,
);

it("accepts current head against historical base in the actual PR delta CLI", () => {
  const result = runGate(evidence(), "delta");
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("Drift gate PASSED");
});

it("rejects legacy empty pages in the actual PR head delta CLI", () => {
  const result = runGate(legacyCursorAtHead(), "delta");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Unbound retained-policy assertion");
});

it.each(["report timestamp", "invocation binding", "AG-UI failure", "auth report entry"])(
  "retains unrelated evidence guard: %s",
  (name) => {
    const data = evidence();
    if (name === "report timestamp") data.observations.generatedAt = "2020-01-01T00:00:00.000Z";
    if (name === "invocation binding")
      data.invocation.drift.assertions.find(
        (row) => row.title === "anthropic-after-unknown comparison",
      )!.consoleContext.availability = "unavailable";
    if (name === "AG-UI failure") data.invocation.agui.exitCode = 1;
    if (name === "auth report entry")
      data.report.entries.push(
        structuredClone(
          fixture.report.entries.find((entry) => entry.scenario === "Anthropic vendor auth")!,
        ),
      );
    const result = runGate(data);
    expect(result.disposition?.effectiveExit).toBe(1);
  },
);

it.each(["changed empty page", "changed comparison", "missing report diff", "extra report diff"])(
  "rejects changed historical base evidence: %s",
  (name) => {
    const data = evidence(true);
    if (name === "changed empty page") {
      data.observations.observations.find(
        (row) => row.caseId === "vendor:anthropic-after-unknown",
      )!.actual.status = 201;
    }
    if (name === "changed comparison") {
      data.invocation.drift.assertions.find(
        (row) => row.title === "anthropic-after-unknown comparison",
      )!.status = "passed";
    }
    const entry = data.report.entries.find(
      (row) => row.scenario === "Native catalog comparison anthropic-after-unknown",
    )!;
    if (name === "missing report diff") entry.diffs.pop();
    if (name === "extra report diff") entry.diffs.push(structuredClone(entry.diffs[0]));
    const result = runGate(data, "cache");
    expect(result.status).toBe(1);
  },
);

/** Live Gemini receipt (runs 42697621424, 42766538763): the other gateway variant. */
function geminiCurrent(): Evidence {
  const data = evidence();
  data.observations.observations.find((row) => row.caseId === "vendor:gemini-auth")!.expected =
    structuredClone(geminiPermissionDenied);
  return data;
}

it.each(["scheduled", "delta"])(
  "accepts both Google no-key variants in %s mode",
  (mode) => {
    const variants: Array<[string, Evidence]> = [
      ["unregistered callers", evidence()],
      ["Permission denied", geminiCurrent()],
    ];
    for (const [variant, data] of variants) {
      const vendor = data.observations.observations.find(
        (row) => row.caseId === "vendor:gemini-auth",
      )!;
      expect(vendor.expected.body.error!.message, variant).toContain(variant);
      const result = runGate(data, mode);
      expect(result.status, `${variant}: ${result.stderr}`).toBe(0);
      if (mode === "delta") expect(result.stdout, variant).toContain("Drift gate PASSED");
      else expect(result.disposition?.effectiveExit, variant).toBe(0);
    }
  },
  30_000,
);

it.each([
  [
    "Gemini local back to 401",
    (data: Evidence) => {
      const local = data.observations.observations.find(
        (row) => row.caseId === "local:gemini-count-auth",
      )!;
      local.actual = structuredClone(
        fixture.observations.observations.find((row) => row.caseId === "local:gemini-count-auth")!
          .actual,
      );
    },
    "Retained local contract changed: local:gemini-count-auth",
  ],
  [
    "Anthropic local body missing request_id",
    (data: Evidence) => {
      const local = data.observations.observations.find(
        (row) => row.caseId === "local:anthropic-count-auth",
      )!;
      delete (local.actual.body as { request_id?: string }).request_id;
    },
    "Unexpected retained-policy Anthropic response",
  ],
  [
    "Anthropic local request_id malformed",
    (data: Evidence) => {
      // A string request_id passes the response check; only the format
      // guard rejects it. Expected and actual agree, so nothing else fires.
      const local = data.observations.observations.find(
        (row) => row.caseId === "local:anthropic-count-auth",
      )!;
      (local.expected.body as { request_id?: string }).request_id = "req_short";
      (local.actual.body as { request_id?: string }).request_id = "req_short";
    },
    "Native auth request_id is missing or malformed",
  ],
  [
    "Anthropic vendor-leg request_id malformed",
    (data: Evidence) => {
      // Only the vendor-leg actual changes. Shape diffs ignore request_id
      // values, so only the vendor-side format guard rejects it.
      const vendor = data.observations.observations.find(
        (row) => row.caseId === "vendor:anthropic-auth",
      )!;
      (vendor.actual.body as { request_id?: string }).request_id = "req_short";
    },
    "Native auth request_id is missing or malformed",
  ],
  [
    "Anthropic vendor-leg request_id missing",
    (data: Evidence) => {
      const vendor = data.observations.observations.find(
        (row) => row.caseId === "vendor:anthropic-auth",
      )!;
      delete (vendor.actual.body as { request_id?: string }).request_id;
    },
    "Unexpected retained-policy Anthropic response",
  ],
  [
    "Anthropic vendor-leg message changed",
    (data: Evidence) => {
      // Shape diffs ignore error.message, so only the vendor-side
      // response check rejects it.
      const vendor = data.observations.observations.find(
        (row) => row.caseId === "vendor:anthropic-auth",
      )!;
      vendor.actual.body.error!.message = "wrong message";
    },
    "Unexpected retained-policy Anthropic response",
  ],
  [
    "Anthropic vendor auth comparison failed",
    (data: Evidence) => {
      data.invocation.drift.assertions.find(
        (row) => row.title === "Anthropic vendor auth comparison",
      )!.status = "failed";
    },
    "Unbound retained-policy assertion: Anthropic vendor auth comparison",
  ],
  [
    "Anthropic vendor auth report entry",
    (data: Evidence) => {
      data.report.entries.push(
        structuredClone(
          fixture.report.entries.find((entry) => entry.scenario === "Anthropic vendor auth")!,
        ),
      );
    },
    "Unexpected native auth differences: anthropic-auth",
  ],
  [
    "Gemini vendor unauthenticated comparison failed",
    (data: Evidence) => {
      data.invocation.drift.assertions.find(
        (row) => row.title === "vendor unauthenticated comparison",
      )!.status = "failed";
    },
    "Unbound retained-policy assertion: vendor unauthenticated comparison",
  ],
  [
    "Gemini vendor leg still sees the legacy local 401",
    (data: Evidence) => {
      const vendor = data.observations.observations.find(
        (row) => row.caseId === "vendor:gemini-auth",
      )!;
      vendor.actual = structuredClone(
        fixture.observations.observations.find((row) => row.caseId === "vendor:gemini-auth")!
          .actual,
      );
    },
    "Unexpected native auth differences: gemini-auth",
  ],
  [
    "Gemini native auth report entry",
    (data: Evidence) => {
      data.report.entries.push(
        structuredClone(
          fixture.report.entries.find((entry) => entry.scenario === "inbound policy divergence")!,
        ),
      );
    },
    "Unexpected native auth differences: gemini-auth",
  ],
  [
    "Anthropic local request_id differs from its header",
    (data: Evidence) => {
      const local = data.observations.observations.find(
        (row) => row.caseId === "local:anthropic-count-auth",
      )!;
      (local.expected.body as { request_id?: string }).request_id = "req_sanitizedLocalAuthId0099";
    },
    "Retained local contract changed: local:anthropic-count-auth",
  ],
  [
    "Anthropic vendor missing-version message change",
    (data: Evidence) => {
      const vendor = data.observations.observations.find(
        (row) => row.caseId === "vendor:anthropic-missing-version",
      )!;
      vendor.expected.body.error!.message = "anthropic-version header missing";
      data.invocation.drift.assertions.find((row) => row.title === missingVersionTitle)!.status =
        "failed";
    },
    "Unexpected vendor missing-version response",
  ],
  [
    "Anthropic missing-version comparison failed",
    (data: Evidence) => {
      data.invocation.drift.assertions.find((row) => row.title === missingVersionTitle)!.status =
        "failed";
    },
    "Intentional comparison invocation mismatch",
  ],
])("rejects a native auth regression at head: %s", (_name, mutate, message) => {
  const data = evidence();
  mutate(data);
  const result = runGate(data);
  expect(result.disposition?.effectiveExit).toBe(1);
  expect(result.stderr).toContain(message);
});

it.each(["server error", "extra error key", "changed message"])(
  "rejects an unexpected Gemini gateway response: %s",
  (name) => {
    const data = geminiCurrent();
    const vendor = data.observations.observations.find(
      (row) => row.caseId === "vendor:gemini-auth",
    )!;
    const error: Record<string, unknown> = vendor.expected.body.error!;
    if (name === "server error") {
      vendor.expected.status = 500;
      error.code = 500;
    }
    if (name === "extra error key") error.unexpected = true;
    if (name === "changed message") error.message = "Something else.";
    const result = runGate(data, "delta");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Unexpected retained-policy Gemini gateway response");
  },
);
