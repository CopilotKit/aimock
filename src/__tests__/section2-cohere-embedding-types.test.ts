import { afterEach, expect, test } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LLMock } from "../llmock.js";
import type { MockServerOptions } from "../types.js";

const servers: LLMock[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function start(fixture = false, options: MockServerOptions = {}) {
  const mock = new LLMock({ port: 0, logLevel: "silent", ...options });
  servers.push(mock);
  if (fixture)
    mock.addFixtures([
      { match: { inputText: "hello", sequenceIndex: 0 }, response: { embedding: [0.1, 0.2] } },
      { match: { inputText: "hello" }, response: { embedding: [0.3, 0.4] } },
    ]);
  await mock.start();
  return mock;
}

async function post(mock: LLMock, value: unknown) {
  const request = {
    model: "embed-v4.0",
    texts: ["hello"],
    input_type: "search_document",
    ...(value === undefined ? {} : { embedding_types: value }),
  };
  const response = await fetch(mock.url + "/v2/embed", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(5000),
  });
  const result = { status: response.status, body: await response.json() };
  process.stdout.write(JSON.stringify({ request, ...result }) + "\n");
  return result;
}

for (const fixture of [false, true]) {
  test.each([
    ...["float", "int8", 7, {}, "", 0, false].map((value) => ({
      value,
      message: "Invalid request: embedding_types must be an array",
    })),
    ...[[7], [null], [{}], [false], [["float"]], ["float", 7]].map((value) => ({
      value,
      message: "Invalid request: embedding_types must be an array of strings",
    })),
  ])(`rejects consumed invalid selector $value fixture=${fixture}`, async ({ value, message }) => {
    const mock = await start(fixture);
    const invalid = await post(mock, value);
    const entry = mock.getLastRequest();
    const valid = await post(mock, ["float"]);
    if (fixture) expect(valid.body.embeddings.float).toEqual([[0.3, 0.4]]);
    else expect(valid.body.embeddings.float[0]).toHaveLength(1024);
    expect(invalid.status).toBe(400);
    expect(invalid.body).toEqual({
      error: {
        message,
        type: "invalid_request_error",
      },
    });
    expect(entry?.response.status).toBe(400);
    if (fixture) expect(entry?.response.fixture?.response).toEqual({ embedding: [0.1, 0.2] });
    else expect(entry?.response.fixture).toBeNull();
  });
  test.each([
    { name: "omitted", value: undefined, keys: ["float"] },
    { name: "null", value: null, keys: ["float"] },
    { name: "empty", value: [], keys: ["float"] },
    { name: "float", value: ["float"], keys: ["float"] },
    {
      name: "multiple and extension",
      value: ["float", "int8", "uint8", "binary", "ubinary", "custom"],
      keys: ["float", "int8", "uint8", "binary", "ubinary", "custom"],
    },
  ])(`preserves $name fixture=${fixture}`, async ({ value, keys }) => {
    const mock = await start(fixture);
    const result = await post(mock, value);
    const control = await post(mock, ["float"]);
    expect(result.status).toBe(200);
    expect(Object.keys(result.body.embeddings)).toEqual(keys);
    // float and unknown extension names keep float vectors; the Cohere
    // typed keys are encoded (see the "encodes ..." tests below).
    for (const key of keys.filter((k) => k === "float" || k === "custom"))
      expect(result.body.embeddings[key]).toEqual(
        fixture ? [[0.1, 0.2]] : control.body.embeddings.float,
      );
    if (fixture) expect(control.body.embeddings.float).toEqual([[0.3, 0.4]]);
    else expect(control.body.embeddings.float[0]).toHaveLength(1024);
  });
}

test.each([{ value: "float" }, { value: [7] }])(
  "preserves explicit error fixtures when selector $value is not consumed",
  async ({ value }) => {
    const mock = await start();
    mock.addFixtures([
      {
        match: { inputText: "hello" },
        response: { status: 429, error: { message: "chosen error", type: "test_error" } },
      },
    ]);
    const result = await post(mock, value);
    expect(result.status).toBe(429);
    expect(result.body.error.message).toBe("chosen error");
  },
);

test.each([{ value: "float" }, { value: [7] }])(
  "preserves strict no-match when selector $value is not consumed",
  async ({ value }) => {
    const mock = await start(false, { strict: true });
    const result = await post(mock, value);
    expect(result.status).toBe(503);
    expect(result.body.error.message).toContain("Strict mode");
  },
);

test.each([{ value: "float" }, { value: [7] }])(
  "preserves real record proxy when selector $value is not consumed",
  async ({ value }) => {
    const upstream = await start();
    upstream.addFixtures([
      {
        match: { inputText: "hello" },
        response: { status: 429, error: { message: "upstream sentinel", type: "test_error" } },
      },
    ]);
    const fixturePath = await mkdtemp(join(tmpdir(), "cohere-selector-"));
    directories.push(fixturePath);
    const mock = await start(false, {
      record: { providers: { cohere: upstream.url }, fixturePath },
    });
    const result = await post(mock, value);
    expect(result.status).toBe(429);
    expect(result.body.error.message).toBe("upstream sentinel");
    expect(upstream.getRequests()).toHaveLength(1);
  },
);

const ALL_TYPES = ["float", "base64", "int8", "uint8", "binary", "ubinary"];

function float32Base64(values: number[]): string {
  const buf = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => buf.writeFloatLE(value, i * 4));
  return buf.toString("base64");
}

async function embed(mock: LLMock, texts: string[], types: unknown = ALL_TYPES) {
  const response = await fetch(mock.url + "/v2/embed", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "embed-v4.0",
      texts,
      input_type: "search_document",
      embedding_types: types,
    }),
    signal: AbortSignal.timeout(5000),
  });
  expect(response.status).toBe(200);
  return (await response.json()).embeddings;
}

test("encodes each embedding_types key like Cohere for a fixture", async () => {
  const mock = await start();
  mock.addFixtures([{ match: { inputText: "hello" }, response: { embedding: [0.1, -0.5, 0.25] } }]);
  const embeddings = await embed(mock, ["hello"]);
  expect(embeddings).toEqual({
    float: [[0.1, -0.5, 0.25]],
    base64: [float32Base64([0.1, -0.5, 0.25])],
    // round(x / maxAbs * 127) with maxAbs = 0.5
    int8: [[25, -127, 64]],
    uint8: [[153, 1, 192]],
    // bits 1,0,1 padded to 0b10100000
    ubinary: [[160]],
    binary: [[32]],
  });
  const decoded = Buffer.from(embeddings.base64[0], "base64");
  expect([0, 1, 2].map((i) => decoded.readFloatLE(i * 4))).toEqual(
    [0.1, -0.5, 0.25].map(Math.fround),
  );
});

test("encodes zero values inside a float vector", async () => {
  const mock = await start();
  mock.addFixtures([{ match: { inputText: "zero" }, response: { embedding: [0.5, 0, -0.5, 0] } }]);
  const embeddings = await embed(mock, ["zero"]);
  expect(embeddings.int8).toEqual([[127, 0, -127, 0]]);
  expect(embeddings.uint8).toEqual([[255, 128, 1, 128]]);
  expect(embeddings.ubinary).toEqual([[0b10000000]]);
  expect(embeddings.binary).toEqual([[0]]);
});

test("base64 alone returns one string per text", async () => {
  const mock = await start();
  mock.addFixtures([{ match: { inputText: "hello" }, response: { embedding: [0.1, -0.5, 0.25] } }]);
  const embeddings = await embed(mock, ["hello", "hello"], ["base64"]);
  expect(embeddings).toEqual({
    base64: [float32Base64([0.1, -0.5, 0.25]), float32Base64([0.1, -0.5, 0.25])],
  });
});

test("encodes each embedding_types key like Cohere for the deterministic fallback", async () => {
  const mock = await start();
  const embeddings = await embed(mock, ["no fixture here"]);
  const floats: number[] = embeddings.float[0];
  expect(floats).toHaveLength(1024);
  expect(embeddings.base64).toEqual([float32Base64(floats)]);
  const maxAbs = Math.max(...floats.map(Math.abs));
  // "+ 0" turns -0 into 0, as JSON serialization does.
  const int8 = floats.map((x) => Math.round((x / maxAbs) * 127) + 0);
  expect(embeddings.int8).toEqual([int8]);
  expect(embeddings.uint8).toEqual([int8.map((x) => x + 128)]);
  const ubinary: number[] = [];
  for (let i = 0; i < floats.length; i += 8) {
    let byte = 0;
    for (let bit = 0; bit < 8; bit++) if (floats[i + bit] > 0) byte |= 0x80 >> bit;
    ubinary.push(byte);
  }
  expect(embeddings.ubinary).toEqual([ubinary]);
  expect(embeddings.binary).toEqual([ubinary.map((x) => x - 128)]);
  for (const v of embeddings.int8[0]) expect(v >= -128 && v <= 127).toBe(true);
  for (const v of embeddings.uint8[0]) expect(v >= 0 && v <= 255).toBe(true);
});

// Recordings of integer-only replies (src/recorder.ts saves the first
// array-valued type as `embedding` when there is no float) must replay
// unchanged for the integer types.
test.each([
  { type: "int8", embedding: [12, -7, 80] },
  { type: "uint8", embedding: [200, 10, 128] },
  { type: "ubinary", embedding: [160, 3] },
  { type: "binary", embedding: [32, -125] },
])("serves integer fixture embedding unchanged for $type", async ({ type, embedding }) => {
  const mock = await start();
  mock.addFixtures([{ match: { inputText: "hello" }, response: { embedding } }]);
  const embeddings = await embed(mock, ["hello"], [type, "float", "base64"]);
  expect(embeddings).toEqual({
    [type]: [embedding],
    float: [embedding],
    base64: [float32Base64(embedding)],
  });
});

test("serves embeddingsByType per int key and derives the rest", async () => {
  const mock = await start();
  mock.addFixtures([
    {
      match: { inputText: "hello" },
      response: { embedding: [0.1, -0.5, 0.25], embeddingsByType: { int8: [12, -7, 80] } },
    },
  ]);
  const embeddings = await embed(mock, ["hello", "hello"]);
  expect(embeddings).toEqual({
    float: [
      [0.1, -0.5, 0.25],
      [0.1, -0.5, 0.25],
    ],
    base64: [float32Base64([0.1, -0.5, 0.25]), float32Base64([0.1, -0.5, 0.25])],
    int8: [
      [12, -7, 80],
      [12, -7, 80],
    ],
    // Not in embeddingsByType: derived from the floats as before.
    uint8: [
      [153, 1, 192],
      [153, 1, 192],
    ],
    ubinary: [[160], [160]],
    binary: [[32], [32]],
  });
});

test("embeddingsByType wins over integer passthrough for its keys only", async () => {
  const mock = await start();
  mock.addFixtures([
    {
      match: { inputText: "hello" },
      response: { embedding: [12, -7, 80], embeddingsByType: { uint8: [1, 2, 3] } },
    },
  ]);
  const embeddings = await embed(mock, ["hello"], ["int8", "uint8"]);
  expect(embeddings).toEqual({ int8: [[12, -7, 80]], uint8: [[1, 2, 3]] });
});

test("ignores a malformed embeddingsByType on replay", async () => {
  const mock = await start();
  mock.addFixtures([
    {
      match: { inputText: "hello" },
      response: { embedding: [0.5, -0.5], embeddingsByType: null } as never,
    },
    {
      match: { inputText: "other" },
      response: { embedding: [0.5, -0.5], embeddingsByType: { int8: "12" } } as never,
    },
  ]);
  expect(await embed(mock, ["hello"], ["int8"])).toEqual({ int8: [[127, -127]] });
  expect(await embed(mock, ["other"], ["int8"])).toEqual({ int8: [[127, -127]] });
});
