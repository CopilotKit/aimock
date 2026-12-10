import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer, type ServerInstance } from "../server.js";
import { loadFixturesFromDir } from "../fixture-loader.js";
import type { Fixture, RecordProviderKey } from "../types.js";

type Json = Record<string, unknown>;

function float32Base64(values: number[]): string {
  const buf = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buf.writeFloatLE(value, i * 4));
  return buf.toString("base64");
}

const GEMINI_PATH = "/v1beta/models/text-embedding-004:embedContent";
const geminiRequest = { content: { parts: [{ text: "hello" }] } };
const cohereRequest = (texts: string[], types: string[]) => ({
  model: "embed-v4.0",
  texts,
  input_type: "search_document",
  embedding_types: types,
});
const cohereBody = (embeddings: Json, texts = ["hello"]) => ({
  id: "emb_1",
  texts,
  embeddings,
  meta: { api_version: { version: "2" } },
  response_type: "embeddings_by_type",
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const close = (server: http.Server) =>
  new Promise<void>((resolve) => server.close(() => resolve()));

async function serve(fixtures: Fixture[], options: Parameters<typeof createServer>[1] = {}) {
  const instance = await createServer(fixtures, { port: 0, logLevel: "silent", ...options });
  cleanups.push(() => close(instance.server));
  return instance;
}

async function upstreamReturning(body: Json) {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => close(upstream));
  return `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
}

const post = (server: ServerInstance, route: string, body: Json) =>
  fetch(`${server.url}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function roundTrip(provider: RecordProviderKey, route: string, request: Json, body: Json) {
  const fixturePath = fs.mkdtempSync(path.join(os.tmpdir(), "aimock-embeddings-"));
  cleanups.push(() => fs.rmSync(fixturePath, { recursive: true, force: true }));
  const providers = { [provider]: await upstreamReturning(body) };
  const recorder = await serve([], { record: { providers, fixturePath } });
  const relayed = await post(recorder, route, request);
  expect(relayed.status).toBe(200);
  await relayed.text();

  const fixtures = loadFixturesFromDir(fixturePath);
  const replayed = await post(await serve(fixtures), route, request);
  return { fixtures, replayed };
}

describe("recorder: Gemini embedContent", () => {
  for (const values of [[0.1, 0.2], []]) {
    it(`records ${values.length} values and replays the same body`, async () => {
      const body = { embedding: { values } };
      const { fixtures, replayed } = await roundTrip("gemini", GEMINI_PATH, geminiRequest, body);

      expect(fixtures.map((f) => f.response)).toEqual([{ embedding: values }]);
      expect(replayed.status).toBe(200);
      expect(await replayed.text()).toBe(JSON.stringify(body));
    });
  }
});

describe("recorder: Cohere v2 embed", () => {
  // Float-only and int-only replies record `embedding` alone, so a recorded
  // int vector replays unchanged for every type.
  const cases: Array<[string, string[], Json, number[]]> = [
    ["a float vector", ["float"], { float: [[0.1, 0.2]] }, [0.1, 0.2]],
    ["an int8 vector", ["int8"], { int8: [[12, -7]] }, [12, -7]],
    ["two int types", ["int8", "uint8"], { int8: [[12, -7]], uint8: [[140, 121]] }, [12, -7]],
    ["an empty vector", ["float"], { float: [[]] }, []],
  ];
  for (const [name, types, embeddings, vector] of cases) {
    it(`records ${name} and replays it`, async () => {
      const request = cohereRequest(["hello"], types);
      const { fixtures, replayed } = await roundTrip(
        "cohere",
        "/v2/embed",
        request,
        cohereBody(embeddings),
      );

      expect(fixtures.map((f) => f.response)).toEqual([{ embedding: vector }]);
      expect(replayed.status).toBe(200);
      expect(((await replayed.json()) as Json).embeddings).toEqual(
        Object.fromEntries(types.map((type) => [type, [vector]])),
      );
    });
  }

  it("records the first vector of a batch, which replay repeats for every text", async () => {
    const request = cohereRequest(["a", "b"], ["float"]);
    const body = cohereBody({ float: [[0.1], [0.2]] }, ["a", "b"]);
    const { fixtures, replayed } = await roundTrip("cohere", "/v2/embed", request, body);

    expect(fixtures.map((f) => f.response)).toEqual([{ embedding: [0.1] }]);
    expect(((await replayed.json()) as Json).embeddings).toEqual({ float: [[0.1], [0.1]] });
  });

  it("decodes a base64 only reply to floats and replays the same string", async () => {
    const request = cohereRequest(["hello"], ["base64"]);
    const base64 = float32Base64([0.1, -0.5, 0.25]);
    const body = cohereBody({ base64: [base64] });
    const { fixtures, replayed } = await roundTrip("cohere", "/v2/embed", request, body);

    expect(fixtures.map((f) => f.response)).toEqual([
      { embedding: [0.1, -0.5, 0.25].map(Math.fround) },
    ]);
    expect(replayed.status).toBe(200);
    expect(((await replayed.json()) as Json).embeddings).toEqual({ base64: [base64] });
  });

  it("prefers float over base64", async () => {
    const { fixtures } = await roundTrip(
      "cohere",
      "/v2/embed",
      cohereRequest(["hello"], ["base64", "float"]),
      cohereBody({ base64: [float32Base64([0.5])], float: [[0.1]] }),
    );
    expect(fixtures.map((f) => f.response)).toEqual([{ embedding: [0.1] }]);
  });

  it("keeps exact int8 next to the floats decoded from base64", async () => {
    const request = cohereRequest(["hello"], ["int8", "base64"]);
    const base64 = float32Base64([0.1, -0.5, 0.25]);
    const body = cohereBody({ int8: [[12, -7, 80]], base64: [base64] });
    const { fixtures, replayed } = await roundTrip("cohere", "/v2/embed", request, body);

    expect(fixtures.map((f) => f.response)).toEqual([
      {
        embedding: [0.1, -0.5, 0.25].map(Math.fround),
        embeddingsByType: { int8: [12, -7, 80] },
      },
    ]);
    expect(((await replayed.json()) as Json).embeddings).toEqual({
      int8: [[12, -7, 80]],
      base64: [base64],
    });
  });

  it("keeps the first vector of every int type next to float", async () => {
    const types = ["int8", "uint8", "binary", "ubinary", "float"];
    const request = cohereRequest(["a", "b"], types);
    const body = cohereBody(
      {
        int8: [
          [12, -7, 80],
          [1, 2, 3],
        ],
        uint8: [
          [140, 121, 208],
          [129, 130, 131],
        ],
        binary: [[32], [33]],
        ubinary: [[160], [161]],
        float: [
          [0.1, -0.5, 0.25],
          [0.2, 0.3, 0.4],
        ],
      },
      ["a", "b"],
    );
    const { fixtures, replayed } = await roundTrip("cohere", "/v2/embed", request, body);

    const byType = { int8: [12, -7, 80], uint8: [140, 121, 208], binary: [32], ubinary: [160] };
    expect(fixtures.map((f) => f.response)).toEqual([
      { embedding: [0.1, -0.5, 0.25], embeddingsByType: byType },
    ]);
    expect(((await replayed.json()) as Json).embeddings).toEqual({
      int8: [byType.int8, byType.int8],
      uint8: [byType.uint8, byType.uint8],
      binary: [byType.binary, byType.binary],
      ubinary: [byType.ubinary, byType.ubinary],
      float: [
        [0.1, -0.5, 0.25],
        [0.1, -0.5, 0.25],
      ],
    });
  });

  for (const [name, value] of [
    ["not base64", "not base64!"],
    ["unpadded base64", "AAAAAA"],
    ["url-safe base64 characters", "AAAAAAAAAAAAAA-_"],
    ["an empty string", ""],
    ["a byte length that is not a multiple of 4", Buffer.from([1, 2, 3]).toString("base64")],
    ["a non-finite value", float32Base64([Number.NaN])],
    ["a non-string entry", 7],
  ] as const) {
    it(`still saves an error for a base64 reply with ${name}`, async () => {
      const request = cohereRequest(["hello"], ["base64"]);
      const body = cohereBody({ base64: [value] });
      const { fixtures } = await roundTrip("cohere", "/v2/embed", request, body);

      expect(fixtures[0].response).toMatchObject({ error: { type: "proxy_error" } });
    });
  }
});
