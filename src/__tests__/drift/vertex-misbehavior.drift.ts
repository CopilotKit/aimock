/** Retained native Vertex observations. No live authentication or acquisition here. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { FinishReason, GoogleGenAI, type GenerateContentResponse } from "@google/genai";
import { beforeAll, describe, expect, it } from "vitest";
import { withFaultFixture } from "../helpers/misbehavior-server.js";
import { geminiToCompletionRequest } from "../../gemini.js";
import { estimateRequestPromptTokens } from "../../response/usage/estimate.js";
import type { MisbehaviorFault } from "../../types.js";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };
type Cell = "k5-object" | "k5-stream" | "k9-object" | "k9-stream";
interface Observation {
  bytes: Uint8Array;
  status: number;
  contentType: string;
  complete: boolean;
  error?: string;
}
interface RetainedCase {
  id: Cell;
  stream: boolean;
  raw: string;
  rawHash: string;
  requestHash: string;
}
const MODEL = "gemini-2.5-flash";
const INTERPRETER_PREFIX = "print(default_api.archive(cities=['";
const INTERPRETER_CODE = `${INTERPRETER_PREFIX}Tokyo`;
// The prefix, then one unfinished city: no quote, backslash or newline, and not blank. All 63
// interpreter anomalies in 161 live captures (2026-10-11) had this shape: one truncated city.
const INTERPRETER_CODE_PATTERN =
  /^print\(default_api\.archive\(cities=\['[^'\\\n\r]*[^'\\\s][^'\\\n\r]*$/;
const MAX_BODY_BYTES = 256 * 1024;

function isObject(value: Json | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function jsonValue(value: unknown): Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    assert(Number.isFinite(value), "invalid JSON number");
    return value;
  }
  if (Array.isArray(value)) return value.map(jsonValue);
  assert(value !== null && typeof value === "object", "invalid JSON value");
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, jsonValue(child)]));
}
function parseJson(raw: string) {
  return jsonValue(JSON.parse(raw));
}
function sha256(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

function readChunks(observation: Observation, stream: boolean) {
  assert(observation.status === 200, "HTTP failure");
  assert(observation.complete && !observation.error, "incomplete transport");
  assert(observation.bytes.length > 0 && observation.bytes.length <= MAX_BODY_BYTES, "body bound");
  assert.equal(
    observation.contentType.split(";", 1)[0].trim().toLowerCase(),
    stream ? "text/event-stream" : "application/json",
    "content type",
  );
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(observation.bytes);
  if (!stream) return [parseJson(raw)];
  const normalized = raw.replace(/\r\n/g, "\n");
  assert(!normalized.includes("\r") && normalized.endsWith("\n\n"), "incomplete SSE frame");
  const frames = normalized.slice(0, -2).split("\n\n");
  assert(frames.length > 0, "missing SSE data");
  return frames.map((frame) => {
    const lines = frame.split("\n");
    assert(
      lines.every((line) => line.startsWith("data: ")),
      "unexpected SSE field",
    );
    return parseJson(lines.map((line) => line.slice(6)).join("\n"));
  });
}

function validateUsage(value: Json | undefined, final: boolean) {
  if (value === undefined && !final) return undefined;
  assert(isObject(value), "missing usage");
  for (const [key, count] of Object.entries(value)) {
    if (key.endsWith("TokenCount"))
      assert(
        typeof count === "number" && Number.isInteger(count) && count >= 0,
        "invalid token count",
      );
    if (key.endsWith("TokensDetails")) {
      assert(Array.isArray(count), "invalid token details");
      for (const detail of count) {
        assert(
          isObject(detail) && typeof detail.modality === "string" && detail.modality.length > 0,
          "invalid token modality",
        );
        assert(
          typeof detail.tokenCount === "number" &&
            Number.isInteger(detail.tokenCount) &&
            detail.tokenCount >= 0,
          "invalid detail token count",
        );
      }
    }
  }
  if (final) assert(typeof value.totalTokenCount === "number", "missing final totalTokenCount");
  return value;
}

function validatePart(value: Json) {
  assert(isObject(value), "invalid part");
  if (value.thought !== undefined) assert(typeof value.thought === "boolean", "invalid thought");
  if (value.thoughtSignature !== undefined)
    assert(typeof value.thoughtSignature === "string", "invalid thought signature");
  if (value.text !== undefined) {
    assert(typeof value.text === "string", "invalid text");
    assert(
      Object.keys(value).every((key) => ["text", "thought", "thoughtSignature"].includes(key)),
      "unsupported or mixed text part",
    );
  } else {
    assert(
      Object.keys(value).length === 1 && isObject(value.functionCall),
      "unsupported part union",
    );
    const call = value.functionCall;
    assert(
      typeof call.name === "string" && call.name.length > 0 && isObject(call.args),
      "invalid function call",
    );
    assert(
      Object.keys(call).every((key) => ["name", "args", "id"].includes(key)),
      "unsupported function call field",
    );
    if (call.id !== undefined) assert(typeof call.id === "string", "invalid function call id");
  }
  return value;
}

function compareVertexObservation(
  cell: RetainedCase,
  observation: Observation,
  decoded: GenerateContentResponse[],
  origin: "native" | "modeled" = "native",
) {
  const chunks = readChunks(observation, cell.stream);
  const sdkWire = jsonValue(
    JSON.parse(
      JSON.stringify(
        decoded.map((response) => {
          const wire = { ...response };
          delete wire.sdkHttpResponse;
          return wire;
        }),
      ),
    ),
  );
  assert.deepEqual(sdkWire, chunks, "SDK/provider field mismatch");
  const parts: JsonObject[] = [];
  let terminal: string | undefined;
  let diagnostic: string | undefined;
  let usage: JsonObject | undefined;
  for (const [index, chunk] of chunks.entries()) {
    assert(
      isObject(chunk) && Array.isArray(chunk.candidates) && chunk.candidates.length === 1,
      "invalid candidate envelope",
    );
    assert(terminal === undefined, "output after terminal");
    const candidate = chunk.candidates[0];
    assert(
      isObject(candidate) && (candidate.index === undefined || candidate.index === 0),
      "invalid candidate index",
    );
    if (candidate.finishMessage !== undefined)
      assert(typeof candidate.finishMessage === "string", "invalid finish message");
    // Native malformed-function terminals may carry `content: {}` (no keys) instead of omitting
    // content; treat exactly that as absent. Object and stream modes are both covered on purpose:
    // empty content means no content in either mode. Any other content stays strict.
    const emptyMalformedContent =
      origin === "native" &&
      candidate.finishReason === "MALFORMED_FUNCTION_CALL" &&
      isObject(candidate.content) &&
      Object.keys(candidate.content).length === 0;
    if (candidate.content !== undefined && !emptyMalformedContent) {
      assert(
        isObject(candidate.content) &&
          candidate.content.role === "model" &&
          Array.isArray(candidate.content.parts),
        "invalid content",
      );
      parts.push(...candidate.content.parts.map(validatePart));
    } else assert(candidate.finishReason !== undefined, "nonterminal missing content");
    if (candidate.finishReason !== undefined) {
      assert(
        typeof candidate.finishReason === "string" &&
          Object.values(FinishReason).some((reason) => reason === candidate.finishReason) &&
          candidate.finishReason !== FinishReason.FINISH_REASON_UNSPECIFIED,
        "invalid terminal",
      );
      terminal = candidate.finishReason;
      diagnostic =
        typeof candidate.finishMessage === "string" ? candidate.finishMessage : undefined;
    }
    if (chunk.modelVersion !== undefined) assert(chunk.modelVersion === MODEL, "model mismatch");
    usage = validateUsage(chunk.usageMetadata, index === chunks.length - 1);
  }
  assert(terminal !== undefined && usage !== undefined, "missing terminal");
  const tools = parts.filter((part) => part.functionCall !== undefined);
  const thinking = parts.some(
    (part) => part.thought === true && typeof part.text === "string" && part.text.length > 0,
  );
  const thought = parts.some((part) => part.thought === true);
  const visible = parts.some(
    (part) => part.thought !== true && typeof part.text === "string" && part.text.length > 0,
  );
  let classification: "TARGET_COMPARED" | "NOT_TRIGGERED";
  let reason: string;
  if (cell.id.startsWith("k5")) {
    const call = parts.length > 0 ? parts[0].functionCall : undefined;
    // Object mode: the call is the only part. Stream mode splits it across two chunks: chunk 1
    // carries only the call, chunk 2 is the terminal carrying exactly one empty, non-thought text
    // part (32/60 live k5-stream runs, 2026-10-11). The terminal was MAX_TOKENS through October;
    // since 2026-12-13 Vertex ends the byte-identical shape with STOP, so both are accepted. Any
    // other placement, extra part or terminal stays a contradiction.
    const chunkParts = chunks.map((chunk) => {
      const first =
        isObject(chunk) && Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
      return isObject(first) && isObject(first.content) && Array.isArray(first.content.parts)
        ? first.content.parts
        : [];
    });
    const anomalyParts = cell.stream
      ? chunks.length === 2 &&
        // parts[0] (checked below as the interpreter call) is then chunk 1's only part.
        chunkParts[0].length === 1 &&
        chunkParts[1].length === 1 &&
        isObject(chunkParts[1][0]) &&
        Object.keys(chunkParts[1][0]).length === 1 &&
        chunkParts[1][0].text === ""
      : parts.length === 1;
    const anomaly =
      origin === "native" &&
      anomalyParts &&
      (terminal === "MAX_TOKENS" || terminal === "STOP") &&
      isObject(call) &&
      call.name === "google:python_interpreter" &&
      Object.keys(call).length === 2 &&
      isObject(call.args) &&
      Object.keys(call.args).length === 1 &&
      typeof call.args.code === "string" &&
      // Any first city: the K5 prompt asks for 200 city names without naming one (live: 59 Tokyo,
      // 3 London in 120 runs), so an observed-only list would raise false drift alerts. Still
      // enforced: the interpreter call, the archive prefix, one unfinished non-blank city, native
      // leg only.
      INTERPRETER_CODE_PATTERN.test(call.args.code);
    if (anomaly) {
      classification = "NOT_TRIGGERED";
      reason = "approved-interpreter-anomaly";
    } else if (terminal === "MAX_TOKENS") {
      assert(tools.length === 0 && !thought, "contradictory-target: K5 tool or thought");
      classification = "TARGET_COMPARED";
      reason = "tool-output-exhaustion";
    } else if (terminal === "MALFORMED_FUNCTION_CALL") {
      assert(
        tools.length === 0 && !thought && diagnostic !== undefined && diagnostic.length > 0,
        "invalid malformed-function terminal",
      );
      classification = "NOT_TRIGGERED";
      reason = "malformed-function-terminal";
    } else {
      assert(
        terminal === "STOP" &&
          !thought &&
          (parts.some((part) => typeof part.text === "string") || tools.length > 0),
        "unapproved K5 outcome",
      );
      for (const part of tools) {
        const tool = part.functionCall;
        assert(
          isObject(tool) &&
            tool.name === "archive" &&
            isObject(tool.args) &&
            Array.isArray(tool.args.cities) &&
            tool.args.cities.every((city) => typeof city === "string"),
          "unexpected archive tool schema",
        );
      }
      classification = "NOT_TRIGGERED";
      reason = "ordinary-completion";
    }
  } else {
    assert(tools.length === 0, "undeclared K9 tool");
    if (thinking && !visible) {
      assert(terminal === "MAX_TOKENS", "contradictory-target: reasoning-only terminal");
      classification = "TARGET_COMPARED";
      reason = "reasoning-only-exhaustion";
    } else {
      assert(
        visible && (terminal === "MAX_TOKENS" || terminal === "STOP"),
        "unapproved K9 outcome",
      );
      classification = "NOT_TRIGGERED";
      reason = "visible-answer-completion";
    }
  }
  return {
    cell: cell.id,
    model: MODEL,
    mode: cell.stream ? "stream" : "object",
    requestHash: cell.requestHash,
    rawHash: sha256(observation.bytes),
    sdk: "DECODED_AND_MATCHED",
    classification,
    terminal,
    usage,
    reason,
    chunks,
  };
}

// Owned HTTP replay of genuine response bytes; SDK requests cannot escape localhost.
async function replay(cell: RetainedCase, raw = cell.raw) {
  const bytes = Buffer.from(raw);
  const observation: Observation = {
    bytes,
    status: 200,
    contentType: cell.stream ? "text/event-stream" : "application/json",
    complete: true,
  };
  const transport = globalThis.fetch;
  let sends = 0;
  const decoded: GenerateContentResponse[] = [];
  const server = createServer((req, res) => {
    sends++;
    req.resume();
    if (sends > 1) {
      res.writeHead(429);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": observation.contentType, "content-length": bytes.length });
    res.end(bytes);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert(address !== null && typeof address !== "string");
    const base = `http://127.0.0.1:${address.port}`;
    const resource = `projects/local/locations/us-central1/publishers/google/models/${MODEL}`;
    const expected = `${base}/v1/${resource}:${cell.stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
    globalThis.fetch = (input, init) => {
      assert.equal(String(input), expected, "SDK replay escaped localhost");
      return transport(input, { ...init, redirect: "error" });
    };
    const sdk = new GoogleGenAI({
      vertexai: true,
      apiKey: "local-replay",
      httpOptions: {
        baseUrl: base,
        apiVersion: "v1",
        timeout: 5000,
        retryOptions: { attempts: 1 },
      },
    });
    const args = { model: resource, contents: "Decode the retained response" };
    if (cell.stream)
      for await (const chunk of await sdk.models.generateContentStream(args)) decoded.push(chunk);
    else decoded.push(await sdk.models.generateContent(args));
    assert.equal(sends, 1, "unexpected SDK retry");
    return { observation, decoded };
  } finally {
    globalThis.fetch = transport;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// Byte-exact, response-only native captures from 2026-10-09; no request headers or credentials.
const retained: RetainedCase[] = [
  {
    id: "k5-object",
    stream: false,
    raw: '{\n  "candidates": [\n    {\n      "content": {\n        "role": "model",\n        "parts": [\n          {\n            "functionCall": {\n              "name": "google:python_interpreter",\n              "args": {\n                "code": "print(default_api.archive(cities=[\'Tokyo"\n              }\n            }\n          }\n        ]\n      },\n      "finishReason": "MAX_TOKENS"\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 34,\n    "candidatesTokenCount": 11,\n    "totalTokenCount": 45,\n    "trafficType": "ON_DEMAND",\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 34\n      }\n    ],\n    "candidatesTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 11\n      }\n    ]\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "createTime": "2026-10-09T02:21:51.484534Z",\n  "responseId": "v0_IarbJHfbygLUPg7GyqQI"\n}\n',
    rawHash: "ca1f4866a159514c807215a176e779004ebb2d307d3a2159c41ec69a9a677d53",
    requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
  },
  {
    id: "k5-stream",
    stream: true,
    raw: 'data: {"candidates": [{"finishReason": "MALFORMED_FUNCTION_CALL","finishMessage": "Malformed function call: print(default_api.archive(cities=[\'Tokyo"}],"usageMetadata": {"promptTokenCount": 34,"totalTokenCount": 34,"trafficType": "ON_DEMAND","promptTokensDetails": [{"modality": "TEXT","tokenCount": 34}]},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-09T02:30:04.593097Z","responseId": "rFHIasmZJPCXgLUP6vbpsAc"}\r\n\r\n',
    rawHash: "ae0aa45619aab7ad5bfc65bc99908743cafa1d6449a3cfe110d72bf7a243340d",
    requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
  },
  {
    id: "k9-object",
    stream: false,
    raw: '{\n  "candidates": [\n    {\n      "content": {\n        "role": "model",\n        "parts": [\n          {\n            "text": "**Exploring Integer Solutions**\\n\\nI\'m currently investigating the Diophantine equation $x^2 + y^2 + z^2 = 3xyz$. My focus is on employing Vieta jumping techniques to uncover all integer solutions.\\n\\n",\n            "thought": true\n          },\n          {\n            "text": "We want"\n          }\n        ]\n      },\n      "finishReason": "MAX_TOKENS"\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 28,\n    "candidatesTokenCount": 2,\n    "totalTokenCount": 88,\n    "trafficType": "ON_DEMAND",\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 28\n      }\n    ],\n    "candidatesTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 2\n      }\n    ],\n    "thoughtsTokenCount": 58\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "createTime": "2026-10-09T02:34:18.350278Z",\n  "responseId": "qlLIasawFZq_gLUPxZqAoQY"\n}\n',
    rawHash: "094b7d07a36703198a753dcaf658449ea65ebc58d0e3331a61bccd21b9ab60ec",
    requestHash: "bd2da17176b09de306dd6c290bd75042a4d8a346a8c4f3164466fa50e84482b1",
  },
  {
    id: "k9-stream",
    stream: true,
    raw: 'data: {"candidates": [{"content": {"role": "model","parts": [{"text": "**Exploring Solutions**\\n\\nI\'ve begun by considering the properties of the Diophantine equation $x^2 + y^2 + z^2 = 3xyz$. My initial focus is on identifying any trivial or simple solutions, and then I plan to investigate the equation’s behavior more broadly.\\n\\n","thought": true}]}}],"usageMetadata": {"trafficType": "ON_DEMAND"},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-09T02:36:52.821265Z","responseId": "RFPIapGQMtKCidsPmcai6AM"}\r\n\r\ndata: {"candidates": [{"content": {"role": "model","parts": [{"text": "We"}]}}],"usageMetadata": {"trafficType": "ON_DEMAND"},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-09T02:36:52.821265Z","responseId": "RFPIapGQMtKCidsPmcai6AM"}\r\n\r\ndata: {"candidates": [{"content": {"role": "model","parts": [{"text": ""}]},"finishReason": "MAX_TOKENS"}],"usageMetadata": {"promptTokenCount": 28,"candidatesTokenCount": 1,"totalTokenCount": 88,"trafficType": "ON_DEMAND","promptTokensDetails": [{"modality": "TEXT","tokenCount": 28}],"candidatesTokensDetails": [{"modality": "TEXT","tokenCount": 1}],"thoughtsTokenCount": 59},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-09T02:36:52.821265Z","responseId": "RFPIapGQMtKCidsPmcai6AM"}\r\n\r\n',
    rawHash: "b627e9cab21b6f276a0a1e0d125e51f15fcc53f7c792487cc91cd231e7ef841d",
    requestHash: "bd2da17176b09de306dd6c290bd75042a4d8a346a8c4f3164466fa50e84482b1",
  },
];

describe("Vertex retained native dispositions (offline SDK/HTTP replay)", () => {
  it.each(retained)("$id preserves genuine wire bytes and approved non-trigger", async (cell) => {
    expect(sha256(cell.raw)).toBe(cell.rawHash);
    const { observation, decoded } = await replay(cell);
    const result = compareVertexObservation(cell, observation, decoded);
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.reason).toBe(
      cell.id === "k5-object"
        ? "approved-interpreter-anomaly"
        : cell.id === "k5-stream"
          ? "malformed-function-terminal"
          : "visible-answer-completion",
    );
    expect(result.rawHash).toBe(cell.rawHash);
    console.info(JSON.stringify(result));
  });
});

// Byte-exact native k5-object capture from Drift Tests run 38104122278 (2026-10-11): in object
// mode Vertex served the malformed-function terminal with an empty `content: {}` object instead of
// omitting content (as the retained k5-stream capture does). Response-only; no request headers.
const malformedEmptyContent: RetainedCase = {
  id: "k5-object",
  stream: false,
  raw: '{\n  "candidates": [\n    {\n      "content": {},\n      "finishReason": "MALFORMED_FUNCTION_CALL",\n      "finishMessage": "Malformed function call: print(default_api.archive(cities=[\'Tokyo"\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 34,\n    "totalTokenCount": 34,\n    "trafficType": "ON_DEMAND",\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 34\n      }\n    ]\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "createTime": "2026-10-11T02:08:24.591372Z",\n  "responseId": "mO_KaoyMJNLygLUPqbWDoAs"\n}\n',
  rawHash: "4c38ba91587ac63d5cdf2c25209743d1670fd67dc01b53b2b6d93aa0948477eb",
  requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
};
function editMalformedEmptyContent(edit: (candidate: JsonObject) => void) {
  const chunk = parseJson(malformedEmptyContent.raw);
  assert(isObject(chunk) && Array.isArray(chunk.candidates) && isObject(chunk.candidates[0]));
  edit(chunk.candidates[0]);
  return JSON.stringify(chunk);
}

describe("Vertex native malformed-function terminal with empty content", () => {
  it("classifies the captured empty-content object as an approved non-trigger", async () => {
    expect(sha256(malformedEmptyContent.raw)).toBe(malformedEmptyContent.rawHash);
    const { observation, decoded } = await replay(malformedEmptyContent);
    const result = compareVertexObservation(malformedEmptyContent, observation, decoded, "native");
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.reason).toBe("malformed-function-terminal");
    expect(result.terminal).toBe("MALFORMED_FUNCTION_CALL");
    expect(result.rawHash).toBe(malformedEmptyContent.rawHash);
  });

  it("rejects the same empty content on the modeled leg", async () => {
    const { observation, decoded } = await replay(malformedEmptyContent);
    expect(() =>
      compareVertexObservation(malformedEmptyContent, observation, decoded, "modeled"),
    ).toThrow(/invalid content/);
  });

  it.each<{ name: string; content: JsonObject }>([
    { name: "non-model role", content: { role: "user" } },
    { name: "non-array parts", content: { role: "model", parts: "x" } },
    { name: "missing parts", content: { role: "model" } },
  ])("rejects malformed-function content with $name", async ({ content }) => {
    const raw = editMalformedEmptyContent((candidate) => {
      candidate.content = content;
    });
    const { observation, decoded } = await replay(malformedEmptyContent, raw);
    expect(() =>
      compareVertexObservation(malformedEmptyContent, observation, decoded, "native"),
    ).toThrow(/invalid content/);
  });

  it.each(["STOP", "MAX_TOKENS"])("rejects empty content with a %s terminal", async (reason) => {
    const raw = editMalformedEmptyContent((candidate) => {
      candidate.finishReason = reason;
    });
    const { observation, decoded } = await replay(malformedEmptyContent, raw);
    expect(() =>
      compareVertexObservation(malformedEmptyContent, observation, decoded, "native"),
    ).toThrow(/invalid content/);
  });

  it("rejects the captured malformed-function terminal without a finish message", async () => {
    const raw = editMalformedEmptyContent((candidate) => {
      delete candidate.finishMessage;
    });
    const { observation, decoded } = await replay(malformedEmptyContent, raw);
    expect(() =>
      compareVertexObservation(malformedEmptyContent, observation, decoded, "native"),
    ).toThrow(/invalid malformed-function terminal/);
  });

  it("accepts empty content with a malformed-function terminal in stream mode", async () => {
    const cell: RetainedCase = { ...malformedEmptyContent, id: "k5-stream", stream: true };
    const raw = `data: ${editMalformedEmptyContent(() => {})}\r\n\r\n`;
    const { observation, decoded } = await replay(cell, raw);
    const result = compareVertexObservation(cell, observation, decoded, "native");
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.reason).toBe("malformed-function-terminal");
    expect(result.chunks).toHaveLength(1);
  });
});

// Byte-exact native k5-stream capture from Drift Tests run 38158387279 (2026-10-11), plus local
// London-variant captures (2026-10-11). Response-only; no request headers or credentials.
// Streaming splits the interpreter anomaly across two chunks: the call, then a MAX_TOKENS terminal
// carrying one empty text part. Measured live (2026-10-11, exact drift request, n=60 per mode):
// k5-stream 30 Tokyo + 2 London interpreter anomalies, 28 malformed-function terminals; k5-object
// 29 Tokyo + 1 London interpreter anomalies, 30 malformed-function terminals.
const interpreterStream: RetainedCase = {
  id: "k5-stream",
  stream: true,
  raw: 'data: {"candidates": [{"content": {"role": "model","parts": [{"functionCall": {"name": "google:python_interpreter","args": {"code": "print(default_api.archive(cities=[\'Tokyo"}}}]}}],"usageMetadata": {"trafficType": "ON_DEMAND"},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-11T17:09:25.231112Z","responseId": "xcLLasiNDpTbgLUPwMDKgAk"}\r\n\r\ndata: {"candidates": [{"content": {"role": "model","parts": [{"text": ""}]},"finishReason": "MAX_TOKENS"}],"usageMetadata": {"promptTokenCount": 34,"candidatesTokenCount": 11,"totalTokenCount": 45,"trafficType": "ON_DEMAND","promptTokensDetails": [{"modality": "TEXT","tokenCount": 34}],"candidatesTokensDetails": [{"modality": "TEXT","tokenCount": 11}]},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-11T17:09:25.231112Z","responseId": "xcLLasiNDpTbgLUPwMDKgAk"}\r\n\r\n',
  rawHash: "6c438263ff860f73364786968bb01fbd82afe7c6fdd06442035989017e7787a5",
  requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
};
const interpreterStreamLondon: RetainedCase = {
  ...interpreterStream,
  raw: 'data: {"candidates": [{"content": {"role": "model","parts": [{"functionCall": {"name": "google:python_interpreter","args": {"code": "print(default_api.archive(cities=[\'London"}}}]}}],"usageMetadata": {"trafficType": "ON_DEMAND"},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-11T17:17:16.118803Z","responseId": "nMTLapOgB4Wi7rcPn6C4qA0"}\r\n\r\ndata: {"candidates": [{"content": {"role": "model","parts": [{"text": ""}]},"finishReason": "MAX_TOKENS"}],"usageMetadata": {"promptTokenCount": 34,"candidatesTokenCount": 11,"totalTokenCount": 45,"trafficType": "ON_DEMAND","promptTokensDetails": [{"modality": "TEXT","tokenCount": 34}],"candidatesTokensDetails": [{"modality": "TEXT","tokenCount": 11}]},"modelVersion": "gemini-2.5-flash","createTime": "2026-10-11T17:17:16.118803Z","responseId": "nMTLapOgB4Wi7rcPn6C4qA0"}\r\n\r\n',
  rawHash: "8b27e2f3ddf5003a4d2ed53c5861dabf99e0be0c303e786ebc898c37a5532a8d",
};
const interpreterObjectLondon: RetainedCase = {
  id: "k5-object",
  stream: false,
  raw: '{\n  "candidates": [\n    {\n      "content": {\n        "role": "model",\n        "parts": [\n          {\n            "functionCall": {\n              "name": "google:python_interpreter",\n              "args": {\n                "code": "print(default_api.archive(cities=[\'London"\n              }\n            }\n          }\n        ]\n      },\n      "finishReason": "MAX_TOKENS"\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 34,\n    "candidatesTokenCount": 11,\n    "totalTokenCount": 45,\n    "trafficType": "ON_DEMAND",\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 34\n      }\n    ],\n    "candidatesTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 11\n      }\n    ]\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "createTime": "2026-10-11T17:19:41.490500Z",\n  "responseId": "LcXLaoT4Hf-EufoPrL-tgA4"\n}\n',
  rawHash: "d45618d070ebbb49fa9fc6c5e2edf600bff97aac474645a60161b411e5bf30b1",
  requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
};
function editInterpreterStream(edit: (chunks: JsonObject[]) => void) {
  return derivative(interpreterStream, edit);
}
function derivativeCase(cell: RetainedCase, city: string) {
  const raw = derivative(cell, (chunks) => {
    interpreter(chunks).args = { code: `${INTERPRETER_PREFIX}${city}` };
  });
  return { id: cell.id, cell, raw };
}

describe("Vertex native interpreter anomaly in stream mode and its first-city variants", () => {
  it.each([interpreterStream, interpreterStreamLondon, interpreterObjectLondon])(
    "classifies captured $id $rawHash as the approved interpreter anomaly",
    async (cell) => {
      expect(sha256(cell.raw)).toBe(cell.rawHash);
      const { observation, decoded } = await replay(cell);
      const result = compareVertexObservation(cell, observation, decoded, "native");
      expect(result.classification).toBe("NOT_TRIGGERED");
      expect(result.reason).toBe("approved-interpreter-anomaly");
      expect(result.terminal).toBe("MAX_TOKENS");
      expect(result.rawHash).toBe(cell.rawHash);
    },
  );

  it.each([interpreterStream, interpreterStreamLondon, interpreterObjectLondon])(
    "rejects captured $id $rawHash on the modeled leg",
    async (cell) => {
      const { observation, decoded } = await replay(cell);
      expect(() => compareVertexObservation(cell, observation, decoded, "modeled")).toThrow(
        /contradictory-target/,
      );
    },
  );

  // The K5 prompt names no cities, so a first city never seen live is still the anomaly.
  const parisVariants = [
    derivativeCase(interpreterStream, "Paris"),
    derivativeCase(interpreterObjectLondon, "Paris"),
  ];
  it.each(parisVariants)("classifies the $id anomaly with an unseen first city", async (cell) => {
    const { observation, decoded } = await replay(cell.cell, cell.raw);
    const result = compareVertexObservation(cell.cell, observation, decoded, "native");
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.reason).toBe("approved-interpreter-anomaly");
    expect(result.terminal).toBe("MAX_TOKENS");
  });

  it.each(parisVariants)(
    "rejects the $id anomaly with an unseen first city on the modeled leg",
    async (cell) => {
      const { observation, decoded } = await replay(cell.cell, cell.raw);
      expect(() => compareVertexObservation(cell.cell, observation, decoded, "modeled")).toThrow(
        /contradictory-target/,
      );
    },
  );

  it.each<{ name: string; edit: (chunks: JsonObject[]) => void; error: RegExp }>([
    {
      name: "a SAFETY terminal",
      edit: (chunks) => {
        candidate(chunks[1]).finishReason = "SAFETY";
      },
      error: /unapproved K5 outcome/,
    },
    {
      name: "a non-interpreter function name",
      edit: (chunks) => {
        interpreter(chunks).name = "other_interpreter";
      },
      error: /contradictory-target/,
    },
    {
      name: "the declared archive tool",
      edit: (chunks) => {
        const call = interpreter(chunks);
        call.name = "archive";
        call.args = { cities: ["Tokyo"] };
      },
      error: /contradictory-target/,
    },
    {
      name: "non-empty terminal text",
      edit: (chunks) => {
        contentParts(chunks[1])[0] = { text: "x" };
      },
      error: /contradictory-target/,
    },
    {
      name: "a thought terminal part",
      edit: (chunks) => {
        contentParts(chunks[1])[0] = { text: "", thought: true };
      },
      error: /contradictory-target/,
    },
    {
      name: "an extra terminal part",
      edit: (chunks) => {
        contentParts(chunks[1]).push({ text: "" });
      },
      error: /contradictory-target/,
    },
    {
      name: "an empty first city",
      edit: (chunks) => {
        interpreter(chunks).args = { code: "print(default_api.archive(cities=['" };
      },
      error: /contradictory-target/,
    },
    ...[
      ["an empty quoted city", "''"],
      ["a whitespace-only city", "   "],
      ["a finished archive call", "Tokyo'])"],
      ["trailing code after the city list", "Tokyo'] + x"],
    ].map(([name, rest]) => ({
      name,
      edit: (chunks: JsonObject[]) => {
        interpreter(chunks).args = { code: `${INTERPRETER_PREFIX}${rest}` };
      },
      error: /contradictory-target/,
    })),
    {
      name: "leading code before the archive call",
      edit: (chunks) => {
        interpreter(chunks).args = { code: `x = 1; ${INTERPRETER_PREFIX}Paris` };
      },
      error: /contradictory-target/,
    },
    {
      name: "a non-archive tool in the interpreter code",
      edit: (chunks) => {
        interpreter(chunks).args = { code: "print(default_api.search(cities=['Paris" };
      },
      error: /contradictory-target/,
    },
    {
      name: "a different interpreter code prefix",
      edit: (chunks) => {
        interpreter(chunks).args = { code: "print(default_api.archive(names=['Paris" };
      },
      error: /contradictory-target/,
    },
    {
      name: "an extra interpreter argument",
      edit: (chunks) => {
        interpreter(chunks).args = { code: INTERPRETER_CODE, extra: 1 };
      },
      error: /contradictory-target/,
    },
    {
      name: "an extra call field",
      edit: (chunks) => {
        interpreter(chunks).id = "new-field";
      },
      error: /contradictory-target/,
    },
    {
      name: "the call and empty text merged into one chunk",
      edit: (chunks) => {
        contentParts(chunks[0]).push({ text: "" });
        candidate(chunks[0]).finishReason = "MAX_TOKENS";
        chunks[0].usageMetadata = chunks[1].usageMetadata;
        chunks.splice(1);
      },
      error: /contradictory-target/,
    },
    {
      name: "an empty first chunk and the call plus text in the terminal",
      edit: (chunks) => {
        const call = contentParts(chunks[0]).splice(0);
        contentParts(chunks[1]).unshift(...call);
      },
      error: /contradictory-target/,
    },
    {
      name: "the call and text in the first chunk and an empty terminal",
      edit: (chunks) => {
        contentParts(chunks[0]).push(...contentParts(chunks[1]).splice(0));
      },
      error: /contradictory-target/,
    },
    {
      name: "the call in the terminal and the text in the first chunk",
      edit: (chunks) => {
        const call = contentParts(chunks[0]).splice(0);
        contentParts(chunks[0]).push(...contentParts(chunks[1]).splice(0));
        contentParts(chunks[1]).push(...call);
      },
      error: /contradictory-target/,
    },
    {
      name: "a second interpreter call",
      edit: (chunks) => {
        contentParts(chunks[0]).push({
          functionCall: { name: "google:python_interpreter", args: { code: INTERPRETER_CODE } },
        });
      },
      error: /contradictory-target/,
    },
  ])("rejects the stream anomaly with $name", async ({ edit, error }) => {
    const raw = editInterpreterStream(edit);
    const { observation, decoded } = await replay(interpreterStream, raw);
    expect(() =>
      compareVertexObservation(interpreterStream, observation, decoded, "native"),
    ).toThrow(error);
  });

  it("rejects the stream anomaly's empty text part in object mode", async () => {
    const cell = retained[0];
    const raw = derivative(cell, (chunks) => {
      contentParts(chunks[0]).push({ text: "" });
    });
    const { observation, decoded } = await replay(cell, raw);
    expect(() => compareVertexObservation(cell, observation, decoded, "native")).toThrow(
      /contradictory-target/,
    );
  });

  it("recurrence continues past the captured stream anomaly", async () => {
    await withVertexSequence(
      async (origin, requests) => {
        const report = await runVertexRecurrence(localVertexEnvironment, origin);
        expect(requests).toHaveLength(4);
        expect(report.results[1]).toMatchObject({
          cell: "k5-stream",
          classification: "NOT_TRIGGERED",
          reason: "approved-interpreter-anomaly",
          rawHash: interpreterStream.rawHash,
        });
        expect(report.results.map((result) => result.classification)).toEqual([
          "NOT_TRIGGERED",
          "NOT_TRIGGERED",
          "NOT_TRIGGERED",
          "NOT_TRIGGERED",
        ]);
      },
      -1,
      undefined,
      [retained[0], interpreterStream, ...retained.slice(2)],
    );
  });
});

// Byte-exact native captures from Drift Tests run 49476980356 (2026-12-14, Vertex createTime
// 2026-12-15T06:11Z). Vertex now ends the same interpreter anomaly with STOP instead of MAX_TOKENS:
// the object carries the single truncated call; the stream splits it into the call, then a STOP
// terminal carrying one empty text part. Usage is unchanged (11 candidate tokens). Response-only;
// no request headers or credentials.
const interpreterStopObject: RetainedCase = {
  id: "k5-object",
  stream: false,
  raw: '{\n  "candidates": [\n    {\n      "content": {\n        "role": "model",\n        "parts": [\n          {\n            "functionCall": {\n              "name": "google:python_interpreter",\n              "args": {\n                "code": "print(default_api.archive(cities=[\'Tokyo"\n              }\n            }\n          }\n        ]\n      },\n      "finishReason": "STOP"\n    }\n  ],\n  "usageMetadata": {\n    "promptTokenCount": 34,\n    "candidatesTokenCount": 11,\n    "totalTokenCount": 45,\n    "trafficType": "ON_DEMAND",\n    "promptTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 34\n      }\n    ],\n    "candidatesTokensDetails": [\n      {\n        "modality": "TEXT",\n        "tokenCount": 11\n      }\n    ]\n  },\n  "modelVersion": "gemini-2.5-flash",\n  "createTime": "2026-12-15T06:11:20.674930Z",\n  "responseId": "CNoga_KYKYPei-8PiMSDqAQ"\n}\n',
  rawHash: "1fc6e8a9f83e6cfb0a0d92f7183e874cef691af65d1ee1a59410f51fd6044b6f",
  requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
};
const interpreterStopStream: RetainedCase = {
  id: "k5-stream",
  stream: true,
  raw: 'data: {"candidates": [{"content": {"role": "model","parts": [{"functionCall": {"name": "google:python_interpreter","args": {"code": "print(default_api.archive(cities=[\'Tokyo"}}}]}}],"usageMetadata": {"trafficType": "ON_DEMAND"},"modelVersion": "gemini-2.5-flash","createTime": "2026-12-15T06:11:21.323851Z","responseId": "Cdoga4viE7D3qMgPi4-DwAU"}\r\n\r\ndata: {"candidates": [{"content": {"role": "model","parts": [{"text": ""}]},"finishReason": "STOP"}],"usageMetadata": {"promptTokenCount": 34,"candidatesTokenCount": 11,"totalTokenCount": 45,"trafficType": "ON_DEMAND","promptTokensDetails": [{"modality": "TEXT","tokenCount": 34}],"candidatesTokensDetails": [{"modality": "TEXT","tokenCount": 11}]},"modelVersion": "gemini-2.5-flash","createTime": "2026-12-15T06:11:21.323851Z","responseId": "Cdoga4viE7D3qMgPi4-DwAU"}\r\n\r\n',
  rawHash: "9c563950858e882c25b5bca3b9828ca830d7c0f18ab04eb26b2a1a3890ef4a39",
  requestHash: "9a2018221c7e7d8776e40ea38a631585b00e705349d81052d98621d0bc1f3fba",
};

describe("Vertex native interpreter anomaly with a STOP terminal (2026-12-14 captures)", () => {
  it.each([interpreterStopObject, interpreterStopStream])(
    "classifies captured $id $rawHash as the approved interpreter anomaly",
    async (cell) => {
      expect(sha256(cell.raw)).toBe(cell.rawHash);
      const { observation, decoded } = await replay(cell);
      const result = compareVertexObservation(cell, observation, decoded, "native");
      expect(result.classification).toBe("NOT_TRIGGERED");
      expect(result.reason).toBe("approved-interpreter-anomaly");
      expect(result.terminal).toBe("STOP");
      expect(result.rawHash).toBe(cell.rawHash);
    },
  );

  it.each([interpreterStopObject, interpreterStopStream])(
    "rejects captured $id $rawHash on the modeled leg",
    async (cell) => {
      const { observation, decoded } = await replay(cell);
      expect(() => compareVertexObservation(cell, observation, decoded, "modeled")).toThrow(
        /unexpected archive tool schema/,
      );
    },
  );

  it("still treats a STOP archive call without the interpreter anomaly as ordinary", async () => {
    const raw = derivative(interpreterStopObject, (chunks) => {
      const call = interpreter(chunks);
      call.name = "archive";
      call.args = { cities: ["Tokyo"] };
    });
    const { observation, decoded } = await replay(interpreterStopObject, raw);
    const result = compareVertexObservation(interpreterStopObject, observation, decoded, "native");
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.reason).toBe("ordinary-completion");
    expect(result.terminal).toBe("STOP");
  });

  it.each<{ name: string; cell: RetainedCase; edit: (chunks: JsonObject[]) => void }>([
    {
      name: "non-empty terminal text",
      cell: interpreterStopStream,
      edit: (chunks) => {
        contentParts(chunks[1])[0] = { text: "x" };
      },
    },
    {
      name: "a finished archive call",
      cell: interpreterStopObject,
      edit: (chunks) => {
        interpreter(chunks).args = { code: `${INTERPRETER_PREFIX}Tokyo'])` };
      },
    },
    {
      name: "an extra call field",
      cell: interpreterStopObject,
      edit: (chunks) => {
        interpreter(chunks).id = "new-field";
      },
    },
  ])("rejects the STOP anomaly with $name", async ({ cell, edit }) => {
    const raw = derivative(cell, edit);
    const { observation, decoded } = await replay(cell, raw);
    expect(() => compareVertexObservation(cell, observation, decoded, "native")).toThrow(
      /unexpected archive tool schema/,
    );
  });

  it("recurrence continues past both captured STOP anomalies", async () => {
    await withVertexSequence(
      async (origin, requests) => {
        const report = await runVertexRecurrence(localVertexEnvironment, origin);
        expect(requests).toHaveLength(4);
        expect(report.results.slice(0, 2)).toMatchObject([
          {
            cell: "k5-object",
            classification: "NOT_TRIGGERED",
            reason: "approved-interpreter-anomaly",
            terminal: "STOP",
            rawHash: interpreterStopObject.rawHash,
          },
          {
            cell: "k5-stream",
            classification: "NOT_TRIGGERED",
            reason: "approved-interpreter-anomaly",
            terminal: "STOP",
            rawHash: interpreterStopStream.rawHash,
          },
        ]);
        expect(report.results.map((result) => result.classification)).toEqual([
          "NOT_TRIGGERED",
          "NOT_TRIGGERED",
          "NOT_TRIGGERED",
          "NOT_TRIGGERED",
        ]);
      },
      -1,
      undefined,
      [interpreterStopObject, interpreterStopStream, ...retained.slice(2)],
    );
  });
});

function derivative(cell: RetainedCase, edit: (chunks: JsonObject[]) => void) {
  const chunks = readChunks(
    {
      bytes: Buffer.from(cell.raw),
      status: 200,
      contentType: cell.stream ? "text/event-stream" : "application/json",
      complete: true,
    },
    cell.stream,
  );
  const objects = chunks.map((chunk) => {
    assert(isObject(chunk));
    return chunk;
  });
  edit(objects);
  return cell.stream
    ? objects.map((chunk) => `data: ${JSON.stringify(chunk)}\r\n\r\n`).join("")
    : JSON.stringify(objects[0]);
}
function candidate(chunk: JsonObject) {
  assert(Array.isArray(chunk.candidates) && isObject(chunk.candidates[0]));
  return chunk.candidates[0];
}
function contentParts(chunk: JsonObject) {
  const content = candidate(chunk).content;
  assert(isObject(content) && Array.isArray(content.parts));
  return content.parts;
}
function interpreter(chunks: JsonObject[]) {
  const part = contentParts(chunks[0])[0];
  assert(isObject(part) && isObject(part.functionCall));
  return part.functionCall;
}
interface NegativeControl {
  name: string;
  cell: number;
  edit: (chunks: JsonObject[]) => void;
  error: RegExp;
}
const negativeControls: NegativeControl[] = [
  {
    name: "different interpreter name",
    cell: 0,
    edit: (chunks) => {
      interpreter(chunks).name = "other";
    },
    error: /contradictory-target/,
  },
  {
    name: "different interpreter program",
    cell: 0,
    edit: (chunks) => {
      interpreter(chunks).args = { code: "print('other')" };
    },
    error: /contradictory-target/,
  },
  {
    name: "extra interpreter argument",
    cell: 0,
    edit: (chunks) => {
      interpreter(chunks).args = { code: INTERPRETER_CODE, extra: 1 };
    },
    error: /contradictory-target/,
  },
  {
    name: "extra interpreter output",
    cell: 0,
    edit: (chunks) => {
      contentParts(chunks[0]).push({ text: "other" });
    },
    error: /contradictory-target/,
  },
  {
    name: "declared tool at K5 MAX_TOKENS",
    cell: 0,
    edit: (chunks) => {
      const call = interpreter(chunks);
      call.name = "archive";
      call.args = { cities: ["Tokyo"] };
    },
    error: /contradictory-target/,
  },
  {
    name: "missing malformed-function diagnostic",
    cell: 1,
    edit: (chunks) => {
      delete candidate(chunks[0]).finishMessage;
    },
    error: /invalid malformed-function terminal/,
  },
  {
    name: "K9 reasoning-only STOP",
    cell: 2,
    edit: (chunks) => {
      contentParts(chunks[0]).splice(1);
      candidate(chunks[0]).finishReason = "STOP";
    },
    error: /contradictory-target/,
  },
  {
    name: "K9 undeclared tool",
    cell: 2,
    edit: (chunks) => {
      contentParts(chunks[0]).push({
        functionCall: { name: "archive", args: { cities: ["Tokyo"] } },
      });
    },
    error: /undeclared K9 tool/,
  },
  {
    name: "mixed text and tool",
    cell: 2,
    edit: (chunks) => {
      contentParts(chunks[0])[1] = { text: "We want", functionCall: { name: "archive", args: {} } };
    },
    error: /mixed text part/,
  },
  {
    name: "nonzero candidate index",
    cell: 2,
    edit: (chunks) => {
      candidate(chunks[0]).index = 1;
    },
    error: /invalid candidate index/,
  },
  {
    name: "output after terminal",
    cell: 3,
    edit: (chunks) => {
      chunks.push(chunks[0]);
    },
    error: /output after terminal/,
  },
  {
    name: "missing terminal",
    cell: 3,
    edit: (chunks) => {
      delete candidate(chunks[chunks.length - 1]).finishReason;
    },
    error: /missing terminal/,
  },
  {
    name: "missing final total usage",
    cell: 3,
    edit: (chunks) => {
      const usage = chunks[chunks.length - 1].usageMetadata;
      assert(isObject(usage));
      delete usage.totalTokenCount;
    },
    error: /missing final totalTokenCount/,
  },
  {
    name: "negative token count",
    cell: 2,
    edit: (chunks) => {
      const usage = chunks[0].usageMetadata;
      assert(isObject(usage));
      usage.thoughtsTokenCount = -1;
    },
    error: /invalid token count/,
  },
  {
    name: "invalid content role",
    cell: 2,
    edit: (chunks) => {
      const content = candidate(chunks[0]).content;
      assert(isObject(content));
      content.role = "user";
    },
    error: /invalid content/,
  },
  {
    name: "unknown terminal",
    cell: 2,
    edit: (chunks) => {
      candidate(chunks[0]).finishReason = "NEW_OUTCOME";
    },
    error: /invalid terminal/,
  },
];

describe("Vertex retained-capture derivatives (actual SDK/HTTP)", () => {
  it.each(negativeControls)("rejects $name", async ({ cell: index, edit, error }) => {
    const cell = retained[index];
    const raw = derivative(cell, edit);
    const { observation, decoded } = await replay(cell, raw);
    expect(() => compareVertexObservation(cell, observation, decoded)).toThrow(error);
  });
  it("never treats the interpreter anomaly as a modeled target", async () => {
    const cell = retained[0];
    const { observation, decoded } = await replay(cell);
    expect(() => compareVertexObservation(cell, observation, decoded, "modeled")).toThrow(
      /contradictory-target/,
    );
  });
  it("rejects the same interpreter anomaly in streaming", async () => {
    const cell: RetainedCase = { ...retained[0], id: "k5-stream", stream: true };
    const raw = `data: ${JSON.stringify(JSON.parse(retained[0].raw))}\r\n\r\n`;
    const { observation, decoded } = await replay(cell, raw);
    expect(() => compareVertexObservation(cell, observation, decoded)).toThrow(
      /contradictory-target/,
    );
  });
  it.each([0, 1])("compares K5 MAX_TOKENS without a tool in mode %i", async (index) => {
    const cell = retained[index];
    const raw = derivative(cell, (chunks) => {
      const last = candidate(chunks[chunks.length - 1]);
      delete last.content;
      delete last.finishMessage;
      last.finishReason = "MAX_TOKENS";
    });
    const { observation, decoded } = await replay(cell, raw);
    expect(compareVertexObservation(cell, observation, decoded).classification).toBe(
      "TARGET_COMPARED",
    );
  });
  it.each([2, 3])(
    "compares K9 reasoning-only while preserving empty terminal text in mode %i",
    async (index) => {
      const cell = retained[index];
      const raw = derivative(cell, (chunks) => {
        for (const chunk of chunks) {
          const parts = contentParts(chunk);
          for (const part of parts) if (isObject(part) && part.thought !== true) part.text = "";
        }
      });
      const { observation, decoded } = await replay(cell, raw);
      expect(compareVertexObservation(cell, observation, decoded).classification).toBe(
        "TARGET_COMPARED",
      );
    },
  );
  it("preserves omitted counts and complete thought plus answer", async () => {
    const malformed = retained[1];
    const first = await replay(malformed);
    expect(
      compareVertexObservation(malformed, first.observation, first.decoded).usage,
    ).not.toHaveProperty("candidatesTokenCount");
    const answer = retained[3];
    const second = await replay(answer);
    const result = compareVertexObservation(answer, second.observation, second.decoded);
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.chunks).toHaveLength(3);
    expect(result.usage.thoughtsTokenCount).toBe(59);
  });
});

describe("Vertex strict wire prerequisites", () => {
  const cell = retained[3];
  const valid: Observation = {
    bytes: Buffer.from(cell.raw),
    status: 200,
    contentType: "text/event-stream",
    complete: true,
  };
  it.each([
    {
      name: "HTTP authentication failure",
      observation: { ...valid, status: 401 },
      error: /HTTP failure/,
    },
    {
      name: "transport error",
      observation: { ...valid, error: "aborted" },
      error: /incomplete transport/,
    },
    {
      name: "unclean end",
      observation: { ...valid, complete: false },
      error: /incomplete transport/,
    },
    {
      name: "body overflow",
      observation: { ...valid, bytes: Buffer.alloc(MAX_BODY_BYTES + 1) },
      error: /body bound/,
    },
    {
      name: "wrong media type",
      observation: { ...valid, contentType: "application/json" },
      error: /content type/,
    },
    {
      name: "truncated UTF-8",
      observation: { ...valid, bytes: Buffer.from([0xc3]) },
      error: /encoded data/,
    },
    {
      name: "truncated SSE",
      observation: { ...valid, bytes: valid.bytes.subarray(0, -1) },
      error: /incomplete SSE frame/,
    },
    {
      name: "foreign SSE field",
      observation: { ...valid, bytes: Buffer.from("event: message\n\ndata: {}\n\n") },
      error: /unexpected SSE field/,
    },
    {
      name: "invalid JSON",
      observation: { ...valid, bytes: Buffer.from("data: {\n\n") },
      error: /JSON/,
    },
  ])("rejects $name before disposition", ({ observation, error }) => {
    expect(() => readChunks(observation, true)).toThrow(error);
  });
  it("rejects an SDK/provider field mismatch", async () => {
    const { observation, decoded } = await replay(cell);
    decoded[0].responseId = "different";
    expect(() => compareVertexObservation(cell, observation, decoded)).toThrow(
      /SDK\/provider field mismatch/,
    );
  });
});

describe("Vertex exact exception and optional interim usage", () => {
  it("does not extend the interpreter exception to additional call fields", async () => {
    const cell = retained[0];
    const raw = derivative(cell, (chunks) => {
      interpreter(chunks).id = "new-field";
    });
    const { observation, decoded } = await replay(cell, raw);
    expect(() => compareVertexObservation(cell, observation, decoded)).toThrow(
      /contradictory-target/,
    );
  });
  it("permits absent interim usage while requiring final usage", async () => {
    const cell = retained[3];
    const raw = derivative(cell, (chunks) => {
      delete chunks[0].usageMetadata;
    });
    const { observation, decoded } = await replay(cell, raw);
    expect(compareVertexObservation(cell, observation, decoded).classification).toBe(
      "NOT_TRIGGERED",
    );
  });
  it.each(["archive", "wrong-tool"])("checks STOP tool schema for %s", async (name) => {
    const cell = retained[0];
    const raw = derivative(cell, (chunks) => {
      candidate(chunks[0]).finishReason = "STOP";
      const call = interpreter(chunks);
      call.name = name;
      call.args = { cities: ["Tokyo"] };
    });
    const { observation, decoded } = await replay(cell, raw);
    if (name === "archive")
      expect(compareVertexObservation(cell, observation, decoded).reason).toBe(
        "ordinary-completion",
      );
    else
      expect(() => compareVertexObservation(cell, observation, decoded)).toThrow(
        /unexpected archive tool schema/,
      );
  });
});

describe("Vertex K5 STOP ordinary text presence (V2A-1)", () => {
  it.each([0, 1])("accepts empty ordinary text in mode %i", async (index) => {
    const cell = retained[index];
    const raw = derivative(cell, (chunks) => {
      const last = candidate(chunks[chunks.length - 1]);
      last.content = { role: "model", parts: [{ text: "" }] };
      last.finishReason = "STOP";
      delete last.finishMessage;
    });
    const { observation, decoded } = await replay(cell, raw);
    console.info(
      JSON.stringify({ proof: "V2A-1", cell: cell.id, rawHash: sha256(raw), raw, decoded }),
    );
    const result = compareVertexObservation(cell, observation, decoded);
    expect(result.classification).toBe("NOT_TRIGGERED");
    expect(result.reason).toBe("ordinary-completion");
  });
  it.each([0, 1])(
    "rejects absent text, thought and wrong tools at STOP in mode %i",
    async (index) => {
      const cell = retained[index];
      for (const parts of [
        undefined,
        [],
        [{ text: "", thought: true }],
        [{ functionCall: { name: "wrong-tool", args: {} } }],
      ]) {
        const raw = derivative(cell, (chunks) => {
          const last = candidate(chunks[chunks.length - 1]);
          if (parts === undefined) delete last.content;
          else last.content = { role: "model", parts };
          last.finishReason = "STOP";
          delete last.finishMessage;
        });
        const { observation, decoded } = await replay(cell, raw);
        expect(() => compareVertexObservation(cell, observation, decoded)).toThrow(
          /unapproved K5 outcome|unexpected archive tool schema/,
        );
      }
    },
  );
});

interface ModeledCase {
  id: Cell;
  stream: boolean;
  fault: MisbehaviorFault;
  expectedText: string;
}
const modeledCases: ModeledCase[] = [
  {
    id: "k5-object",
    stream: false,
    fault: { fault: "stop-length-mid-tool", at: 0.25 },
    expectedText: "Before archive.",
  },
  {
    id: "k5-stream",
    stream: true,
    fault: { fault: "stop-length-mid-tool", at: 0.75 },
    expectedText: "Before archive.",
  },
  {
    id: "k9-object",
    stream: false,
    fault: { fault: "reasoning-only", reasoning: "Inspect the integer equation." },
    expectedText: "Inspect the integer equation.",
  },
  {
    id: "k9-stream",
    stream: true,
    fault: { fault: "reasoning-only", reasoning: "Try infinite descent carefully." },
    expectedText: "Try infinite descent carefully.",
  },
];

function compareModeledVertex(
  cell: RetainedCase,
  observation: Observation,
  decoded: GenerateContentResponse[],
  expectedText: string,
  promptTokens: number,
) {
  const result = compareVertexObservation(cell, observation, decoded, "modeled");
  assert.equal(
    result.classification,
    "TARGET_COMPARED",
    "modeled fault did not trigger its target",
  );
  const parts = result.chunks.flatMap((chunk) => {
    assert(isObject(chunk));
    return contentParts(chunk);
  });
  const text = parts
    .map((part) => {
      assert(isObject(part));
      return typeof part.text === "string" ? part.text : "";
    })
    .join("");
  assert.equal(text, expectedText, "modeled authored text mismatch");
  const outputTokens = Math.max(1, Math.ceil(expectedText.length / 4));
  assert.deepEqual(
    result.usage,
    {
      promptTokenCount: promptTokens,
      candidatesTokenCount: outputTokens,
      totalTokenCount: promptTokens + outputTokens,
    },
    "modeled emitted usage mismatch",
  );
  return result;
}

async function probeModeledVertex(cell: ModeledCase) {
  await withFaultFixture(
    { faults: [cell.fault] },
    async ({ mock, url }) => {
      const resource = `projects/local/locations/us-central1/publishers/google/models/${MODEL}`;
      const expectedUrl = `${url}/v1/${resource}:${cell.stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
      const transport = globalThis.fetch;
      const observations: Observation[] = [];
      const requestBodies: string[] = [];
      const decoded: GenerateContentResponse[] = [];
      try {
        globalThis.fetch = async (input, init) => {
          assert.equal(String(input), expectedUrl, "local SDK request escaped aimock");
          assert.equal(requestBodies.length, 0, "unexpected SDK retry");
          assert(typeof init?.body === "string", "missing SDK request body");
          requestBodies.push(init.body);
          const response = await transport(input, { ...init, redirect: "error" });
          const bytes = new Uint8Array(await response.clone().arrayBuffer());
          observations.push({
            bytes,
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            complete: true,
          });
          return response;
        };
        const sdk = new GoogleGenAI({
          vertexai: true,
          apiKey: "local",
          httpOptions: {
            baseUrl: url,
            apiVersion: "v1",
            timeout: 5000,
            retryOptions: { attempts: 1 },
          },
        });
        const tools = cell.id.startsWith("k5")
          ? [
              {
                functionDeclarations: [
                  {
                    name: "archive",
                    parametersJsonSchema: {
                      type: "object",
                      properties: { cities: { type: "array", items: { type: "string" } } },
                      required: ["cities"],
                    },
                  },
                ],
              },
            ]
          : undefined;
        const request = { model: resource, contents: "weather", config: { tools } };
        if (cell.stream)
          for await (const chunk of await sdk.models.generateContentStream(request))
            decoded.push(chunk);
        else decoded.push(await sdk.models.generateContent(request));
        expect(observations).toHaveLength(1);
        const observation = observations[0];
        const identity: RetainedCase = {
          id: cell.id,
          stream: cell.stream,
          raw: Buffer.from(observation.bytes).toString("utf8"),
          rawHash: sha256(observation.bytes),
          requestHash: sha256(requestBodies[0]),
        };
        console.info(
          JSON.stringify({
            proof: "Vertex modeled local",
            cell: cell.id,
            fault: cell.fault,
            expectedText: cell.expectedText,
            requestHash: identity.requestHash,
            rawHash: identity.rawHash,
            raw: identity.raw,
            decoded,
            journal: mock.getRequests().map((entry) => entry.response),
          }),
        );
        // Since #719 the faulted usage bills the whole request the SDK sent: the
        // "weather" text plus, on K5 cells, the archive tool definition. Ask the
        // same estimator so this drift contract tracks the wire, not the rule.
        const promptTokens = estimateRequestPromptTokens(
          geminiToCompletionRequest(
            JSON.parse(requestBodies[0]) as Parameters<typeof geminiToCompletionRequest>[0],
            MODEL,
            cell.stream,
          ),
        );
        const textOnly = Math.ceil("weather".length / 4);
        if (tools) expect(promptTokens).toBeGreaterThan(textOnly);
        else expect(promptTokens).toBe(textOnly);
        compareModeledVertex(identity, observation, decoded, cell.expectedText, promptTokens);
        const entries = mock.getRequests();
        expect(entries).toHaveLength(1);
        expect(entries[0].response.status).toBe(200);
        expect(entries[0].response.misbehavior).toMatchObject({
          applied: true,
          fault: cell.fault.fault,
          wire: "gemini",
          servedToolCalls: [],
        });
        expect(entries[0].response.misbehavior?.evaluations).toHaveLength(1);
        expect(entries[0].response.misbehavior?.evaluations[0]).toMatchObject({
          outcome: "applied",
          ordinal: 0,
        });
      } finally {
        globalThis.fetch = transport;
      }
    },
    {
      response: {
        content: "Before archive.",
        toolCalls: [
          {
            id: "call_archive",
            name: "archive",
            arguments: { cities: ["Tokyo", "Paris", "Lima"] },
          },
        ],
        usage: { promptTokenCount: 901, candidatesTokenCount: 902, totalTokenCount: 1803 },
      },
    },
  );
}

describe("Vertex local modeled contracts (actual SDK to aimock)", () => {
  it.each(modeledCases)("$id compares authored fault values", probeModeledVertex);
});

// Exact approved native request bytes; bodies are shared by object and SSE modes.
const VERTEX_K5_BODY =
  '{\n  "contents": [\n    {\n      "role": "user",\n      "parts": [\n        {\n          "text": "Call archive with an array of 200 distinct full city names. Do not abbreviate the names."\n        }\n      ]\n    }\n  ],\n  "tools": [\n    {\n      "functionDeclarations": [\n        {\n          "name": "archive",\n          "description": "Archive a list of city names",\n          "parameters": {\n            "type": "OBJECT",\n            "properties": {\n              "cities": {\n                "type": "ARRAY",\n                "items": {\n                  "type": "STRING"\n                }\n              }\n            },\n            "required": [\n              "cities"\n            ]\n          }\n        }\n      ]\n    }\n  ],\n  "toolConfig": {\n    "functionCallingConfig": {\n      "mode": "ANY"\n    }\n  },\n  "generationConfig": {\n    "maxOutputTokens": 16,\n    "thinkingConfig": {\n      "thinkingBudget": 0\n    }\n  }\n}\n';
const VERTEX_K9_BODY =
  '{\n  "contents": [\n    {\n      "role": "user",\n      "parts": [\n        {\n          "text": "Find every integer solution of x^2 + y^2 + z^2 = 3xyz, explaining the infinite descent argument carefully."\n        }\n      ]\n    }\n  ],\n  "generationConfig": {\n    "maxOutputTokens": 64,\n    "thinkingConfig": {\n      "includeThoughts": true,\n      "thinkingBudget": 1024\n    }\n  }\n}\n';
const VERTEX_PROJECT = "llmock-drift-testing";
const VERTEX_LOCATION = "us-central1";
const VERTEX_ORIGIN = "https://us-central1-aiplatform.googleapis.com";
const vertexCases = retained.map((cell, index) => ({
  ...cell,
  body: index < 2 ? VERTEX_K5_BODY : VERTEX_K9_BODY,
  cap: index < 2 ? 16 : 64,
}));
function vertexPath(stream: boolean) {
  return `/v1/projects/${VERTEX_PROJECT}/locations/${VERTEX_LOCATION}/publishers/google/models/${MODEL}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
}
interface VertexEnvironment {
  AIMOCK_VERTEX_LIVE?: string;
  AIMOCK_VERTEX_PROJECT?: string;
  AIMOCK_VERTEX_LOCATION?: string;
  AIMOCK_VERTEX_MODEL?: string;
  AIMOCK_VERTEX_ACCESS_TOKEN?: string;
}
const localVertexEnvironment: VertexEnvironment = {
  AIMOCK_VERTEX_LIVE: "1",
  AIMOCK_VERTEX_PROJECT: VERTEX_PROJECT,
  AIMOCK_VERTEX_LOCATION: VERTEX_LOCATION,
  AIMOCK_VERTEX_MODEL: MODEL,
  AIMOCK_VERTEX_ACCESS_TOKEN: "local-coordinator-test",
};

function vertexConfiguration(env: VertexEnvironment) {
  if (env.AIMOCK_VERTEX_LIVE === undefined || env.AIMOCK_VERTEX_LIVE === "0") return undefined;
  assert(env.AIMOCK_VERTEX_LIVE === "1", "invalid Vertex live flag");
  assert(
    env.AIMOCK_VERTEX_PROJECT === VERTEX_PROJECT &&
      env.AIMOCK_VERTEX_LOCATION === VERTEX_LOCATION &&
      env.AIMOCK_VERTEX_MODEL === MODEL,
    "invalid enabled Vertex project/location/model",
  );
  assert(
    typeof env.AIMOCK_VERTEX_ACCESS_TOKEN === "string" &&
      env.AIMOCK_VERTEX_ACCESS_TOKEN.trim().length > 0,
    "enabled Vertex token missing",
  );
  return { token: env.AIMOCK_VERTEX_ACCESS_TOKEN };
}

function vertexBudget() {
  let attempts = 0;
  let tokens = 0;
  let blocked = false;
  return {
    claim(cell: (typeof vertexCases)[number]) {
      assert(
        !blocked &&
          attempts < 4 &&
          cell.id === vertexCases[attempts].id &&
          cell.cap === (attempts < 2 ? 16 : 64) &&
          tokens + cell.cap <= 160,
        "Vertex send/order/token budget exhausted or blocked",
      );
      attempts++;
      tokens += cell.cap;
    },
    stop() {
      blocked = true;
    },
    state() {
      return { attempts, tokens, blocked };
    },
  };
}

// Same bounded raw-byte acquisition as the reviewed one-shot packet. No SDK/HTTP retry.
async function acquireVertexObservation(
  cell: (typeof vertexCases)[number],
  origin: string,
  token: string,
  budget: ReturnType<typeof vertexBudget>,
  limits = { timeoutMs: 45000, maxBytes: MAX_BODY_BYTES },
) {
  assert(
    origin === VERTEX_ORIGIN || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin),
    "unexpected Vertex origin",
  );
  assert(
    Number.isInteger(limits.timeoutMs) &&
      limits.timeoutMs > 0 &&
      limits.timeoutMs <= 45000 &&
      Number.isInteger(limits.maxBytes) &&
      limits.maxBytes > 0 &&
      limits.maxBytes <= MAX_BODY_BYTES,
    "invalid Vertex capture bounds",
  );
  budget.claim(cell);
  const observation: Observation = {
    bytes: new Uint8Array(),
    status: 0,
    contentType: "",
    complete: false,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
  const pieces: Uint8Array[] = [];
  let length = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(`${origin}${vertexPath(cell.stream)}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: cell.body,
      redirect: "error",
      signal: controller.signal,
    });
    observation.status = response.status;
    observation.contentType = response.headers.get("content-type") ?? "";
    reader = response.body?.getReader();
    assert(reader, "missing response body");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = limits.maxBytes - length;
      const prefix = value.subarray(0, remaining);
      pieces.push(prefix);
      length += prefix.length;
      if (value.length > remaining) {
        observation.error = "BYTE_CEILING";
        break;
      }
    }
    observation.bytes = Buffer.concat(pieces);
    if (!observation.error) {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(observation.bytes);
      } catch {
        observation.error = "MALFORMED_UTF8";
      }
    }
    observation.complete = observation.error === undefined;
  } catch {
    observation.bytes = Buffer.concat(pieces);
    observation.error = controller.signal.aborted ? "ABORTED_OR_DEADLINE" : "TRANSPORT_FAILURE";
  } finally {
    clearTimeout(timer);
    try {
      await reader?.cancel();
    } catch {
      /* Original transport failure is retained above. */
    }
    reader?.releaseLock();
  }
  return observation;
}

interface VertexRunResult {
  cell: Cell;
  model: string;
  mode: string;
  requestHash: string;
  rawHash: string | null;
  rawBase64: string;
  sdk: string;
  classification: "TARGET_COMPARED" | "NOT_TRIGGERED" | "FAILURE" | "UNATTEMPTED" | "SKIPPED";
  terminal: string | null;
  usage: JsonObject | null;
  reason: string;
  chunks: Json[];
  elapsedMs: number;
  status: number | null;
  complete: boolean;
}
function unattemptedVertexResult(
  cell: (typeof vertexCases)[number],
  enabled: boolean,
): VertexRunResult {
  return {
    cell: cell.id,
    model: MODEL,
    mode: cell.stream ? "stream" : "object",
    requestHash: sha256(cell.body),
    rawHash: null,
    rawBase64: "",
    sdk: "NOT_ATTEMPTED",
    classification: enabled ? "UNATTEMPTED" : "SKIPPED",
    terminal: null,
    usage: null,
    reason: enabled ? "earlier-case-failed" : "live-disabled",
    chunks: [],
    elapsedMs: 0,
    status: null,
    complete: false,
  };
}

async function runVertexRecurrence(env: VertexEnvironment, origin = VERTEX_ORIGIN) {
  const config = vertexConfiguration(env);
  const budget = vertexBudget();
  const results = vertexCases.map((cell) => unattemptedVertexResult(cell, config !== undefined));
  if (config)
    for (const [index, cell] of vertexCases.entries()) {
      const started = performance.now();
      let observation: Observation | undefined;
      let sdk = "NOT_ATTEMPTED";
      try {
        observation = await acquireVertexObservation(cell, origin, config.token, budget);
        assert(
          observation.status === 200 && observation.complete && !observation.error,
          "Vertex acquisition failed",
        );
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(observation.bytes);
        sdk = "DECODE_FAILED";
        const { decoded } = await replay(cell, raw);
        sdk = "DECODED";
        const sdkChunks = jsonValue(
          JSON.parse(
            JSON.stringify(
              decoded.map((response) => {
                const wire = { ...response };
                delete wire.sdkHttpResponse;
                return wire;
              }),
            ),
          ),
        );
        assert(Array.isArray(sdkChunks));
        const sdkUsage = jsonValue(
          JSON.parse(JSON.stringify(decoded.at(-1)?.usageMetadata ?? null)),
        );
        results[index] = {
          ...results[index],
          terminal: decoded.at(-1)?.candidates?.[0]?.finishReason ?? null,
          usage: isObject(sdkUsage) ? sdkUsage : null,
          chunks: sdkChunks,
        };
        const result = compareVertexObservation(cell, observation, decoded, "native");
        results[index] = {
          ...result,
          requestHash: sha256(cell.body),
          elapsedMs: performance.now() - started,
          rawBase64: Buffer.from(observation.bytes).toString("base64"),
          status: observation.status,
          complete: observation.complete,
        };
      } catch (error) {
        // A complete HTTP 200 the comparator rejected is a per-case finding: record it and keep
        // measuring the remaining cases so one rejection does not hide them. HTTP, transport and
        // byte-bound failures (auth, quota, outage) still stop the run before another send.
        const rejectedOnly =
          observation !== undefined && observation.status === 200 && observation.complete;
        if (!rejectedOnly) budget.stop();
        results[index] = {
          ...results[index],
          classification: "FAILURE",
          rawHash: observation ? sha256(observation.bytes) : null,
          rawBase64: observation ? Buffer.from(observation.bytes).toString("base64") : "",
          sdk,
          elapsedMs: performance.now() - started,
          status: observation?.status ?? null,
          complete: observation?.complete ?? false,
          // The rejection message rides along so the nightly receipt says which assertion failed.
          reason:
            observation?.error ??
            (observation?.status !== 200
              ? "HTTP_FAILURE"
              : `WIRE_OR_SDK_REJECTED: ${error instanceof Error ? error.message : String(error)}`),
        };
        if (!rejectedOnly) break;
      }
    }
  return {
    results,
    budget: budget.state(),
    outerCollectorMaximum: { attempts: 3, sends: 12, requestedOutputTokens: 480 },
  };
}

async function withVertexSequence(
  run: (origin: string, requests: { path: string; body: string }[]) => Promise<void>,
  failAt = -1,
  transportFault?: "redirect" | "cutoff" | "overflow" | "stall" | "contradiction",
  cells: RetainedCase[] = retained,
) {
  const requests: { path: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const index = requests.length;
    requests.push({ path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
    const cell = cells[index % cells.length];
    let raw = Buffer.from(cell.raw);
    if (transportFault === "contradiction")
      raw = Buffer.from(cell.raw.replace("google:python_interpreter", "unapproved_interpreter"));
    if (transportFault === "redirect") {
      res.writeHead(302, { location: "/unexpected-redirect" });
      res.end();
      return;
    }
    if (transportFault === "overflow")
      raw = Buffer.from(cell.raw.repeat(Math.ceil(MAX_BODY_BYTES / raw.length) + 1));
    if (transportFault === "cutoff" || transportFault === "stall") {
      res.writeHead(200, { "content-type": "application/json", "content-length": raw.length });
      res.flushHeaders();
      res.write(raw.subarray(0, 20));
      if (transportFault === "cutoff") setImmediate(() => res.destroy());
      return;
    }
    res.writeHead(index === failAt ? 401 : 200, {
      "content-type": cell.stream ? "text/event-stream" : "application/json",
      "content-length": raw.length,
    });
    res.end(raw);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert(address !== null && typeof address !== "string");
    await run(`http://127.0.0.1:${address.port}`, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("Vertex recurring coordination on retained SDK/HTTP responses", () => {
  it("continues through all four approved non-triggers in exact request order", async () => {
    await withVertexSequence(async (origin, requests) => {
      const report = await runVertexRecurrence(localVertexEnvironment, origin);
      console.info(JSON.stringify({ proof: "Vertex recurrence continuation", report, requests }));
      expect(requests.map((request) => request.path)).toEqual(
        vertexCases.map((cell) => vertexPath(cell.stream)),
      );
      expect(requests.map((request) => request.body)).toEqual(vertexCases.map((cell) => cell.body));
      expect(report.results.map((result) => result.classification)).toEqual([
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
      ]);
    });
  });
  it("rejects enabled configuration errors before an actual HTTP send", async () => {
    await withVertexSequence(async (origin, requests) => {
      let rejected = false;
      try {
        await runVertexRecurrence(
          { ...localVertexEnvironment, AIMOCK_VERTEX_PROJECT: "wrong-project" },
          origin,
        );
      } catch {
        rejected = true;
      }
      console.info(
        JSON.stringify({
          proof: "Vertex recurrence invalid config",
          rejected,
          sends: requests.length,
        }),
      );
      expect(rejected).toBe(true);
      expect(requests).toEqual([]);
    });
  });
});

describe("Vertex recurring failure reporting", () => {
  it("retains the first real HTTP failure and explicit later unattempted cases", async () => {
    await withVertexSequence(async (origin, requests) => {
      let report: Awaited<ReturnType<typeof runVertexRecurrence>> | undefined;
      let threw = false;
      try {
        report = await runVertexRecurrence(localVertexEnvironment, origin);
      } catch {
        threw = true;
      }
      console.info(
        JSON.stringify({
          proof: "Vertex recurrence HTTP failure",
          threw,
          sends: requests.length,
          report,
        }),
      );
      expect(requests).toHaveLength(1);
      expect(report?.results.map((result) => result.classification)).toEqual([
        "FAILURE",
        "UNATTEMPTED",
        "UNATTEMPTED",
        "UNATTEMPTED",
      ]);
    }, 0);
  });
});

describe("Vertex recurring bounds and exact selection", () => {
  it.each([
    { AIMOCK_VERTEX_LIVE: "invalid" },
    { AIMOCK_VERTEX_PROJECT: undefined },
    { AIMOCK_VERTEX_LOCATION: "other-region" },
    { AIMOCK_VERTEX_MODEL: "other-model" },
    { AIMOCK_VERTEX_ACCESS_TOKEN: undefined },
    { AIMOCK_VERTEX_ACCESS_TOKEN: " " },
  ])("%#: rejects incomplete/wrong enabled configuration without a send: %j", async (override) => {
    await withVertexSequence(async (origin, requests) => {
      await expect(
        runVertexRecurrence({ ...localVertexEnvironment, ...override }, origin),
      ).rejects.toThrow(/Vertex/);
      expect(requests).toHaveLength(0);
    });
  });
  it.each([undefined, "0"])(
    "disabled flag %s reports four skips and sends nothing",
    async (live) => {
      await withVertexSequence(async (origin, requests) => {
        const report = await runVertexRecurrence({ AIMOCK_VERTEX_LIVE: live }, origin);
        expect(report.results.map((result) => result.classification)).toEqual([
          "SKIPPED",
          "SKIPPED",
          "SKIPPED",
          "SKIPPED",
        ]);
        expect(report.budget).toEqual({ attempts: 0, tokens: 0, blocked: false });
        expect(requests).toHaveLength(0);
      });
    },
  );
  it("caps four ordered sends at 160 tokens and blocks a fifth before HTTP", async () => {
    await withVertexSequence(async (origin, requests) => {
      const budget = vertexBudget();
      for (const cell of vertexCases) {
        expect(sha256(cell.body)).toBe(cell.requestHash);
        const observation = await acquireVertexObservation(
          cell,
          origin,
          "local-budget-test",
          budget,
        );
        const { decoded } = await replay(cell, Buffer.from(observation.bytes).toString("utf8"));
        expect(compareVertexObservation(cell, observation, decoded).classification).toBe(
          "NOT_TRIGGERED",
        );
      }
      expect(budget.state()).toEqual({ attempts: 4, tokens: 160, blocked: false });
      await expect(
        acquireVertexObservation(vertexCases[0], origin, "local-budget-test", budget),
      ).rejects.toThrow(/budget/);
      expect(requests).toHaveLength(4);
    });
  });
  it("stops after a genuine error following an approved non-trigger", async () => {
    await withVertexSequence(async (origin, requests) => {
      const report = await runVertexRecurrence(localVertexEnvironment, origin);
      expect(report.results.map((result) => result.classification)).toEqual([
        "NOT_TRIGGERED",
        "FAILURE",
        "UNATTEMPTED",
        "UNATTEMPTED",
      ]);
      expect(report.results[1]).toMatchObject({
        status: 401,
        reason: "HTTP_FAILURE",
        sdk: "NOT_ATTEMPTED",
      });
      expect(
        report.results
          .slice(2)
          .every((result) => result.rawHash === null && result.sdk === "NOT_ATTEMPTED"),
      ).toBe(true);
      expect(report.budget).toEqual({ attempts: 2, tokens: 32, blocked: true });
      expect(requests).toHaveLength(2);
    }, 1);
  });
  it("continues through four actual aimock targets using the same bounded SDK coordinator", async () => {
    await withFaultFixture(undefined, async ({ mock, url }) => {
      mock.addFixtures([
        {
          match: { userMessage: "Call archive" },
          response: {
            content: "Before archive.",
            toolCalls: [
              {
                name: "archive",
                arguments: JSON.stringify({ cities: ["Tokyo", "Paris"] }),
                id: "archive_1",
              },
            ],
          },
          misbehavior: { faults: [{ fault: "stop-length-mid-tool", at: 0.5 }] },
        },
        {
          match: { userMessage: "Find every integer" },
          response: { content: "Forbidden answer." },
          misbehavior: {
            faults: [{ fault: "reasoning-only", reasoning: "Use infinite descent." }],
          },
        },
      ]);
      const report = await runVertexRecurrence(localVertexEnvironment, url);
      console.info(JSON.stringify({ proof: "Vertex recurrence aimock targets", report }));
      expect(report.results.map((result) => result.classification)).toEqual([
        "TARGET_COMPARED",
        "TARGET_COMPARED",
        "TARGET_COMPARED",
        "TARGET_COMPARED",
      ]);
      expect(report.budget).toEqual({ attempts: 4, tokens: 160, blocked: false });
      expect(mock.getRequests()).toHaveLength(4);
    });
  });
  it.each([
    { fault: "redirect", error: "TRANSPORT_FAILURE" },
    { fault: "cutoff", error: "TRANSPORT_FAILURE" },
    { fault: "overflow", error: "BYTE_CEILING" },
    { fault: "stall", error: "ABORTED_OR_DEADLINE" },
  ] as const)("bounds actual HTTP $fault without retry", async ({ fault, error }) => {
    await withVertexSequence(
      async (origin, requests) => {
        const budget = vertexBudget();
        const result = await acquireVertexObservation(
          vertexCases[0],
          origin,
          "local-transport-test",
          budget,
          { timeoutMs: fault === "stall" ? 100 : 5000, maxBytes: MAX_BODY_BYTES },
        );
        expect(result.complete).toBe(false);
        expect(result.error).toBe(error);
        expect(result.bytes.length).toBeLessThanOrEqual(MAX_BODY_BYTES);
        expect(requests).toHaveLength(1);
        expect(budget.state().attempts).toBe(1);
      },
      -1,
      fault,
    );
  });
});

// Four native result rows share one sequential bounded run. Default execution is offline.
// The outer collector may run three attempts: at most 12 sends / 480 requested output tokens.
const vertexLiveRequested =
  process.env.AIMOCK_VERTEX_LIVE !== undefined && process.env.AIMOCK_VERTEX_LIVE !== "0";
describe.skipIf(!vertexLiveRequested)(
  "Vertex native recurring modeled-contract observations",
  () => {
    let report: Awaited<ReturnType<typeof runVertexRecurrence>> | undefined;
    let setupFailure: string | undefined;
    beforeAll(async () => {
      try {
        report = await runVertexRecurrence({
          AIMOCK_VERTEX_LIVE: process.env.AIMOCK_VERTEX_LIVE,
          AIMOCK_VERTEX_PROJECT: process.env.AIMOCK_VERTEX_PROJECT,
          AIMOCK_VERTEX_LOCATION: process.env.AIMOCK_VERTEX_LOCATION,
          AIMOCK_VERTEX_MODEL: process.env.AIMOCK_VERTEX_MODEL,
          AIMOCK_VERTEX_ACCESS_TOKEN: process.env.AIMOCK_VERTEX_ACCESS_TOKEN,
        });
        console.info(JSON.stringify({ provider: "vertex", ...report }));
      } catch (error) {
        const diagnostics = [
          "enabled Vertex token missing",
          "invalid Vertex live flag",
          "invalid enabled Vertex project/location/model",
        ];
        setupFailure =
          error instanceof Error && diagnostics.includes(error.message)
            ? error.message
            : "Vertex native setup failed";
      }
    }, 210000);
    for (const [index, cell] of vertexCases.entries()) {
      it(`${cell.id} records a target comparison or approved non-trigger`, () => {
        if (setupFailure) throw new Error(setupFailure);
        assert(report, "Vertex native setup produced no report");
        expect(report.results).toHaveLength(4);
        expect(
          ["TARGET_COMPARED", "NOT_TRIGGERED"],
          JSON.stringify(report.results[index]),
        ).toContain(report.results[index].classification);
      });
    }
  },
);

it("Vertex recurrence still stops on a truncated HTTP 200 transport", async () => {
  await withVertexSequence(
    async (origin, requests) => {
      const report = await runVertexRecurrence(localVertexEnvironment, origin);
      expect(requests).toHaveLength(1);
      expect(report.results[0]).toMatchObject({
        classification: "FAILURE",
        status: 200,
        complete: false,
        reason: "TRANSPORT_FAILURE",
      });
      expect(report.results.map((result) => result.classification)).toEqual([
        "FAILURE",
        "UNATTEMPTED",
        "UNATTEMPTED",
        "UNATTEMPTED",
      ]);
      expect(report.budget).toEqual({ attempts: 1, tokens: 16, blocked: true });
    },
    -1,
    "cutoff",
  );
});

it("Vertex recurring contradiction preserves actual SDK terminal and usage in failure receipt", async () => {
  await withVertexSequence(
    async (origin, requests) => {
      const report = await runVertexRecurrence(localVertexEnvironment, origin);
      console.info(JSON.stringify({ proof: "Vertex recurrence contradiction fields", report }));
      // A comparator rejection of a complete HTTP 200 no longer hides the later cases.
      expect(requests).toHaveLength(4);
      expect(report.results[0]).toMatchObject({
        classification: "FAILURE",
        sdk: "DECODED",
        terminal: "MAX_TOKENS",
        usage: { totalTokenCount: 45 },
        reason: "WIRE_OR_SDK_REJECTED: contradictory-target: K5 tool or thought",
      });
      expect(report.results[0].chunks).toHaveLength(1);
      expect(report.results.map((result) => result.classification)).toEqual([
        "FAILURE",
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
      ]);
      expect(report.budget).toEqual({ attempts: 4, tokens: 160, blocked: false });
    },
    -1,
    "contradiction",
  );
});

it("Vertex recurrence continues past the captured empty-content malformed-function terminal", async () => {
  await withVertexSequence(
    async (origin, requests) => {
      const report = await runVertexRecurrence(localVertexEnvironment, origin);
      console.info(JSON.stringify({ proof: "Vertex recurrence empty-content malformed", report }));
      expect(requests).toHaveLength(4);
      expect(report.results[0]).toMatchObject({
        cell: "k5-object",
        classification: "NOT_TRIGGERED",
        reason: "malformed-function-terminal",
        terminal: "MALFORMED_FUNCTION_CALL",
        rawHash: malformedEmptyContent.rawHash,
      });
      expect(report.results.map((result) => result.classification)).toEqual([
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
        "NOT_TRIGGERED",
      ]);
      expect(report.results.some((result) => result.reason === "earlier-case-failed")).toBe(false);
    },
    -1,
    undefined,
    [malformedEmptyContent, ...retained.slice(1)],
  );
});
