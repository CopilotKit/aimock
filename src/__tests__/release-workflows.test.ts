import { spawnSync, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const release = readFileSync(
  resolve(__dirname, "../../.github/workflows/publish-release.yml"),
  "utf8",
);
const standalonePytestPublish = resolve(__dirname, "../../.github/workflows/publish-pytest.yml");
const unitTests = readFileSync(resolve(__dirname, "../../.github/workflows/test-unit.yml"), "utf8");

describe("release workflow sequencing", () => {
  it("publishes pytest only from the Release workflow after npm", () => {
    const pytestJob = release.slice(release.indexOf("  publish-pytest:"));
    expect(pytestJob).toContain("needs: [build, publish]");
    expect(pytestJob).toContain("environment: pypi");
    // Behaviour of this gate — including that it retries npm rather than
    // racing it — lives in npm-publish-verify-workflow.test.ts, which executes
    // the step's own run body. This only pins the sequencing claim.
    expect(pytestJob).toContain('npm view "${PKG}@${VERSION}" version');
    expect(existsSync(standalonePytestPublish)).toBe(false);
  });
});

describe("unit-test CLI coverage", () => {
  it("builds the CLI before running the unit suite", () => {
    expect(unitTests.indexOf("pnpm build")).toBeGreaterThan(-1);
    expect(unitTests.indexOf("pnpm build")).toBeLessThan(unitTests.indexOf("pnpm test"));
  });
});

/**
 * The pypi gate on pushes that change no version.
 *
 * publish-pytest has `environment: pypi`. When its job `if:` passes, GitHub
 * creates a pending deployment and the run waits for approval. Before the
 * build job checked PyPI, that `if:` passed on every push to main where npm
 * already had the version, so each such push left a Release run waiting.
 */
describe("release workflow pypi gate", () => {
  const PROBE_STEP = "Check if pytest version is on PyPI";

  function jobBlock(name: string): string {
    const start = release.indexOf(`\n  ${name}:\n`);
    if (start === -1) throw new Error(`publish-release.yml: no job ${name}`);
    const rest = release.slice(start + 1);
    const next = rest.slice(1).search(/\n {2}[a-z][\w-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  }

  /** The probe step's `run: |` body, dedented. Throws if it is not found. */
  function probeBody(): string {
    const lines = jobBlock("build").split("\n");
    const at = lines.findIndex((l) => l.includes(`- name: ${PROBE_STEP}`));
    if (at === -1) throw new Error(`build job: no step named ${PROBE_STEP}`);
    let i = at + 1;
    while (i < lines.length && !/^\s*run: \|\s*$/.test(lines[i])) {
      if (/^\s*- (name|uses): /.test(lines[i])) throw new Error(`${PROBE_STEP}: no run block`);
      i++;
    }
    const indent = lines[i].length - lines[i].trimStart().length + 2;
    const out: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.trim() && l.length - l.trimStart().length < indent) break;
      out.push(l.slice(indent));
    }
    return out.join("\n").trimEnd() + "\n";
  }

  /** A python3 with tomllib (3.11+), as setup-python gives the build job. */
  const PYTHON = ["python3.13", "python3.12", "python3.11", "python3"].find(
    (p) => spawnSync(p, ["-c", "import tomllib"], { stdio: "ignore" }).status === 0,
  );

  /** Run the committed probe body with `curl` answering `codes` in turn. */
  function observe(codes: string[]): { outputs: Record<string, string>; stdout: string } {
    const dir = mkdtempSync(join(tmpdir(), "pypi-probe-"));
    try {
      mkdirSync(join(dir, "packages/aimock-pytest"), { recursive: true });
      writeFileSync(
        join(dir, "packages/aimock-pytest/pyproject.toml"),
        '[project]\nname = "aimock-pytest"\nversion = "9.8.7"\n',
      );
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(join(dir, "codes"), codes.join("\n") + "\n");
      writeFileSync(
        join(bin, "curl"),
        `#!/bin/sh\necho "$@" >> "${dir}/curl.log"\n` +
          `code=$(head -n1 "${dir}/codes"); sed -i.bak 1d "${dir}/codes"\nprintf '%s' "$code"\n`,
      );
      writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
      symlinkSync(execFileSync("which", [PYTHON!]).toString().trim(), join(bin, "python3"));
      for (const f of ["curl", "sleep"]) chmodSync(join(bin, f), 0o755);
      writeFileSync(join(dir, "out"), "");
      const res = spawnSync("bash", ["-e", "-c", probeBody()], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GITHUB_OUTPUT: join(dir, "out"),
        },
        encoding: "utf8",
      });
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(readFileSync(join(dir, "curl.log"), "utf8")).toContain(
        "https://pypi.org/pypi/aimock-pytest/9.8.7/json",
      );
      const outputs = Object.fromEntries(
        readFileSync(join(dir, "out"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => l.split("=", 2) as [string, string]),
      );
      return { outputs, stdout: res.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("publish-pytest is skipped unless the build job found the pytest version missing", () => {
    const build = jobBlock("build");
    expect(build).not.toMatch(/^ {4}environment:/m);
    expect(build).toContain("pytest_published: ${{ steps.pytest_check.outputs.pytest_published }}");
    expect(jobBlock("publish-pytest")).toContain(
      "needs.build.outputs.pytest_published == 'false' &&",
    );
  });

  it("finds a python with tomllib (a skipped guard here proves nothing in CI)", () => {
    if (!PYTHON && process.env.CI) throw new Error("no python3 with tomllib on this runner");
    expect(true).toBe(true);
  });

  it.skipIf(!PYTHON)("EXECUTED: a version already on PyPI (200) skips publish-pytest", () => {
    const { outputs } = observe(["200"]);
    expect(outputs).toEqual({ pytest_version: "9.8.7", pytest_published: "true" });
  });

  it.skipIf(!PYTHON)("EXECUTED: a version not on PyPI (404) runs publish-pytest", () => {
    const { outputs } = observe(["404"]);
    expect(outputs).toEqual({ pytest_version: "9.8.7", pytest_published: "false" });
  });

  it.skipIf(!PYTHON)("EXECUTED: a transient error is retried, not taken as a verdict", () => {
    const { outputs } = observe(["503", "200"]);
    expect(outputs.pytest_published).toBe("true");
  });

  it.skipIf(!PYTHON)(
    "EXECUTED: PyPI unreachable leaves publish-pytest enabled, with a warning",
    () => {
      const { outputs, stdout } = observe(["000", "502", "503"]);
      expect(outputs.pytest_published).toBe("false");
      expect(stdout).toContain("::warning::");
    },
  );
});
