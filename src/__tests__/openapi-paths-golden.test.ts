/**
 * Golden: the `paths` object of `GET /__aimock/openapi.json`, captured from
 * aimock v1.49.4 (f993ea18).
 *
 * Every path key and every method key in the golden must still exist, with a
 * deep-equal value. New paths and new methods are allowed, so routes can be
 * added; a changed or removed path or method fails.
 *
 * The golden is written only by a one-off run with
 * `OPENAPI_PATHS_GOLDEN_WRITE=1`, which refuses when `CI` is set.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LLMock } from "../llmock.js";

const GOLDEN = fileURLToPath(
  new URL("./__snapshots__/openapi-paths-f993ea18.json", import.meta.url),
);
const WRITE = process.env.OPENAPI_PATHS_GOLDEN_WRITE === "1";

type Paths = Record<string, Record<string, unknown>>;

/** `CI` counts as set unless it is empty, `0` or `false`. */
function ciIsSet(): boolean {
  const ci = process.env.CI;
  return ci !== undefined && !/^(?:|0|false)$/i.test(ci.trim());
}

/**
 * Every path and method of `golden` that `actual` lacks or holds with a
 * different value, as `"<METHOD> <path>"` (or `"<path>"` for a missing path).
 * Paths and methods only in `actual` are allowed.
 */
function pathsDrift(golden: Paths, actual: Paths): string[] {
  const drift: string[] = [];
  for (const [path, methods] of Object.entries(golden)) {
    const now = Object.hasOwn(actual, path) ? actual[path] : undefined;
    if (now === undefined) {
      drift.push(`missing path ${path}`);
      continue;
    }
    for (const [method, value] of Object.entries(methods)) {
      if (!Object.hasOwn(now, method)) drift.push(`missing ${method.toUpperCase()} ${path}`);
      else if (!isDeepStrictEqual(now[method], value)) {
        drift.push(`changed ${method.toUpperCase()} ${path}`);
      }
    }
  }
  return drift;
}

function readGolden(): Paths {
  return JSON.parse(readFileSync(GOLDEN, "utf8")) as Paths;
}

let mock: LLMock;
let paths: Paths;

beforeAll(async () => {
  mock = new LLMock({ port: 0, logLevel: "silent" });
  await mock.start();
  const res = await fetch(`${mock.url}/__aimock/openapi.json`);
  expect(res.status).toBe(200);
  paths = ((await res.json()) as { paths: Paths }).paths;
});

afterAll(async () => {
  await mock.stop();
});

describe("OpenAPI paths golden (f993ea18)", () => {
  it("keeps every golden path and method unchanged", () => {
    if (WRITE) {
      if (ciIsSet()) throw new Error("OPENAPI_PATHS_GOLDEN_WRITE=1 refuses to run when CI is set");
      writeFileSync(GOLDEN, JSON.stringify(paths, null, 2) + "\n");
      return;
    }
    expect(existsSync(GOLDEN), `golden file not found: ${GOLDEN}`).toBe(true);
    expect(pathsDrift(readGolden(), paths)).toEqual([]);
  });

  it("the comparator fails on a changed method value", () => {
    const golden = readGolden();
    const copy = structuredClone(golden);
    const [path, methods] = Object.entries(copy)[0];
    const method = Object.keys(methods)[0];
    copy[path][method] = { changed: true };
    expect(pathsDrift(golden, copy)).toEqual([`changed ${method.toUpperCase()} ${path}`]);
  });

  it("the comparator fails on a missing path or method, and allows extra keys", () => {
    const golden = readGolden();
    const [path, methods] = Object.entries(golden)[0];
    const method = Object.keys(methods)[0];
    const noPath = structuredClone(golden);
    delete noPath[path];
    expect(pathsDrift(golden, noPath)).toEqual([`missing path ${path}`]);
    const noMethod = structuredClone(golden);
    delete noMethod[path][method];
    expect(pathsDrift(golden, noMethod)).toEqual([`missing ${method.toUpperCase()} ${path}`]);
    const extra = structuredClone(golden);
    extra["/__aimock/new-route"] = { get: {} };
    extra[path].trace = { added: true };
    expect(pathsDrift(golden, extra)).toEqual([]);
  });
});
