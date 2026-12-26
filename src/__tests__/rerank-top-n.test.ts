import { describe, it } from "vitest";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import type * as http from "node:http";
import { handleRerank, type RerankFixture } from "../rerank.js";
import { Journal } from "../journal.js";
import { Logger } from "../logger.js";

const results = [
  { index: 2, relevance_score: 0.99 },
  { index: 0, relevance_score: 0.85 },
  { index: 1, relevance_score: 0.5 },
];
const fixtures: RerankFixture[] = [{ match: "test", results }];

async function rerank(
  fields: Record<string, unknown> = {},
  options: {
    strict?: boolean;
    headers?: http.IncomingHttpHeaders;
    rerankTopN?: "off" | "limit" | null;
  } = {},
  registeredFixtures = fixtures,
) {
  const req = new Readable({ read() {} }) as http.IncomingMessage;
  req.method = "POST";
  req.url = "/v2/rerank";
  req.headers = options.headers ?? {};
  let status = 0;
  let response = "";
  const res = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  }) as http.ServerResponse;
  res.writeHead = ((code: number) => {
    status = code;
    return res;
  }) as typeof res.writeHead;
  res.end = ((body: string) => {
    response = body;
    return res;
  }) as typeof res.end;
  const journal = new Journal();
  await handleRerank(
    req,
    res,
    JSON.stringify({
      query: "test",
      model: "rerank-v3.5",
      documents: ["first", "second", "third"],
      ...fields,
    }),
    registeredFixtures,
    journal,
    {
      logger: new Logger("silent"),
      strict: options.strict,
      // null leaves the policy unset, the default a caller gets.
      policy:
        options.rerankTopN === null ? undefined : { rerankTopN: options.rerankTopN ?? "limit" },
    },
    () => {},
  );
  return { status, body: JSON.parse(response), entries: journal.getAll() };
}

describe("rerank top_n", () => {
  it("limits results without changing their ranking, indices, or scores", async () => {
    const response = await rerank({ top_n: 1 });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.results, [results[0]]);
    assert.equal(response.entries.length, 1);
    assert.equal(response.entries[0].service, "rerank");
    assert.equal(response.entries[0].response.status, 200);
  });

  it("preserves fixtures for later requests without a limit", async () => {
    const registeredFixtures: RerankFixture[] = [
      { match: "test", results: results.map((result) => ({ ...result })) },
    ];
    await rerank({ top_n: 1 }, {}, registeredFixtures);
    const response = await rerank({}, {}, registeredFixtures);
    assert.deepEqual(response.body.results, results);
    assert.deepEqual(registeredFixtures[0].results, results);
  });

  for (const topN of [2, 3, 10]) {
    it(`returns up to ${topN} results`, async () => {
      const response = await rerank({ top_n: topN });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.results, results.slice(0, topN));
    });
  }

  for (const topN of [0, -1, 1.5, "1", null, true, [], {}]) {
    it(`ignores invalid top_n ${JSON.stringify(topN)}`, async () => {
      const response = await rerank({ top_n: topN });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.results, results);
      assert.equal(response.entries.length, 1);
      assert.equal(response.entries[0].response.status, 200);
    });
  }

  for (const topN of [1, 2, 10, 0, -1, 1.5, "1", null]) {
    it(`returns every result by default for top_n ${JSON.stringify(topN)}`, async () => {
      const response = await rerank({ top_n: topN }, { rerankTopN: null });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body.results, results);
    });
  }

  it("reads the policy from the request header", async () => {
    const on = { "x-aimock-policy": "rerankTopN=limit" };
    const limited = await rerank({ top_n: 1 }, { rerankTopN: null, headers: on });
    assert.deepEqual(limited.body.results, [results[0]]);
    const off = { "x-aimock-policy": "rerankTopN=off" };
    const full = await rerank({ top_n: 1 }, { headers: off });
    assert.deepEqual(full.body.results, results);
  });

  it("retains lenient empty results and strict fixture-miss errors", async () => {
    const lenient = await rerank({ query: "missing", top_n: 1 });
    assert.equal(lenient.status, 200);
    assert.deepEqual(lenient.body.results, []);
    const strict = await rerank({ query: "missing", top_n: 1 }, { strict: true });
    assert.equal(strict.status, 503);
    assert.equal(strict.body.error.code, "no_fixture_match");
  });

  it("applies the limit to fixture hits under a strict header override", async () => {
    const response = await rerank({ top_n: 1 }, { headers: { "x-aimock-strict": "true" } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.results, [results[0]]);
    assert.equal(response.entries[0].response.strictOverride, true);
  });
});
