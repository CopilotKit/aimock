import { describe, expect, it } from "vitest";
import * as http from "node:http";
import * as net from "node:net";
import {
  UpstreamGate,
  admitUpstream,
  attachSecurityContext,
  createUpstreamGate,
  denialWire,
  gateUpstreamHttp,
  getSecurityContext,
  hasNoUpstreamPolicy,
  matchesModelPattern,
  noteUpstreamEgress,
  renderUpstreamDenial,
  settleUpstream,
  upstreamModel,
} from "../upstream-gate.js";
import { resolveRequestDecisions } from "../response/policy.js";
import { prepareEgressHeaders, proxyAndRecord } from "../recorder.js";
import { Journal } from "../journal.js";
import { Logger } from "../logger.js";
import { resolveInboundAuth } from "../api-key-auth.js";
import { createServer } from "../server.js";
import type { MockServerOptions, RecordConfig } from "../types.js";

function pair(): { req: http.IncomingMessage; res: http.ServerResponse } {
  const req = new http.IncomingMessage(new net.Socket());
  const res = new http.ServerResponse(req);
  return { req, res };
}

function gate(lines: string[] = [], now: () => number = () => 1_000_000) {
  return new UpstreamGate({ accessLog: true, log: (line) => lines.push(line), now });
}

function attached(
  g: UpstreamGate,
  keyId: string,
  policy: Parameters<UpstreamGate["attach"]>[2]["policy"],
) {
  const p = pair();
  g.attach(p.req, p.res, { keyId, keyFingerprint: "f", policy }, "1.2.3.4");
  return p;
}

const OPEN = { upstream: true } as const;
const M = { provider: "openai", model: "m" };

describe("upstream gate: policy checks", () => {
  it("matches exact model names and trailing-* prefixes only", () => {
    expect(matchesModelPattern(["gpt-5.4-mini"], "gpt-5.4-mini")).toBe(true);
    expect(matchesModelPattern(["gpt-5.4-mini"], "gpt-5.4")).toBe(false);
    expect(matchesModelPattern(["claude-*"], "claude-sonnet-4")).toBe(true);
    expect(matchesModelPattern(["claude-*"], "gpt-4")).toBe(false);
    expect(matchesModelPattern(["claude-*"], undefined)).toBe(false);
    // A prefix pattern matches at the start only, not anywhere in the name.
    expect(matchesModelPattern(["claude-*"], "anthropic/claude-sonnet-4")).toBe(false);
    // An empty model (a body with `"model":""`) matches nothing, not even `*`.
    expect(matchesModelPattern(["*"], "")).toBe(false);
    expect(matchesModelPattern(["*"], "any-model")).toBe(true);
  });

  it("reads the forwarded model: Gemini/Vertex from the path, everything else from the body", () => {
    // Inbound route and forwarded path are the same here (an upstream base with no path).
    const model = (body: string | Buffer, path: string, provider: string) =>
      upstreamModel(body, path, provider, path);
    expect(model('{"model":"gpt-4o"}', "/v1/chat/completions", "openai")).toBe("gpt-4o");
    expect(model(Buffer.from('{"model":"x"}'), "/v1/messages", "anthropic")).toBe("x");
    expect(
      model('{"model":"other"}', "/v1beta/models/gemini-2.5-flash:generateContent", "gemini"),
    ).toBe("gemini-2.5-flash");
    expect(model('{"model":"gemini-x"}', "/v1beta/openai/chat/completions", "gemini")).toBe(
      "gemini-x",
    );
    // A query string can never supply the model.
    expect(model('{"model":"gpt-4o"}', "/v1/chat/completions?x=models/allowed:go", "openai")).toBe(
      "gpt-4o",
    );
    expect(model("{}", "/v1beta/models/real:generateContent?x=/models/fake:go", "gemini")).toBe(
      "real",
    );
    // Encoded or backslashed path models and duplicate body keys have no model.
    expect(
      model("{}", "/v1beta/models/gpt-4o-mini%2F..:generateContent", "gemini"),
    ).toBeUndefined();
    expect(model("{}", "/v1beta/models/a\\b:generateContent", "gemini")).toBeUndefined();
    expect(
      model(
        '{"model":"gpt-4o-mini","x":{"model":"n"},"model":"gpt-5"}',
        "/v1/chat/completions",
        "openai",
      ),
    ).toBeUndefined();
    expect(
      model('{"model":"gpt-4o-mini","mod\\u0065l":"gpt-5"}', "/v1/chat/completions", "openai"),
    ).toBeUndefined();
    expect(
      model('{"model":"gpt-4o-mini","x":{"model":"nested"}}', "/v1/chat/completions", "openai"),
    ).toBe("gpt-4o-mini");
    // Multipart and missing models have no model; Bedrock's is in its path.
    expect(model("--boundary\r\n", "/v1/audio/transcriptions", "openai")).toBeUndefined();
    expect(model("{}", "/model/anthropic.claude/invoke", "bedrock")).toBe("anthropic.claude");
  });

  it("decides OpenAI-compatible vs native from the inbound route, not the upstream path (A3)", () => {
    // An upstream base with a path prefix: the forwarded path no longer starts
    // with /v1beta/openai/, but the inbound route does.
    expect(
      upstreamModel(
        '{"model":"gemini-2.5-flash"}',
        "/prefix/v1beta/v1beta/openai/chat/completions",
        "gemini",
        "/v1beta/openai/chat/completions",
      ),
    ).toBe("gemini-2.5-flash");
    // Vertex's OpenAI-compatible endpoint is a body-model route too.
    expect(
      upstreamModel(
        '{"model":"google/gemini-2.5-flash"}',
        "/prefix/v1/projects/p/locations/l/endpoints/openapi/chat/completions",
        "vertexai",
        "/v1/projects/p/locations/l/endpoints/openapi/chat/completions",
      ),
    ).toBe("google/gemini-2.5-flash");
    // Native routes still read the model from the forwarded path, anchored at its end.
    expect(
      upstreamModel(
        '{"model":"other"}',
        "/prefix/v1beta/v1beta/models/gemini-2.5-flash:generateContent",
        "gemini",
        "/v1beta/models/gemini-2.5-flash:generateContent?alt=sse",
      ),
    ).toBe("gemini-2.5-flash");
    expect(
      upstreamModel(
        "{}",
        "/prefix/v1beta/v1beta/models/a%2Fb:generateContent",
        "gemini",
        "/v1beta/models/a%2Fb:generateContent",
      ),
    ).toBeUndefined();
    // A fragment cannot make a native route look like a body-model route.
    expect(
      upstreamModel(
        '{"model":"gpt-4o-mini"}',
        "/v1beta/models/gemini-2.5-pro:generateContent",
        "gemini",
        "/v1beta/models/gemini-2.5-pro:generateContent#/openai/chat/completions",
      ),
    ).toBe("gemini-2.5-pro");
  });

  it("has no model when dot segments or encoded separators can change the path sent (B1)", () => {
    // Each pair: the raw inbound route, and the URL sent once its dot segments
    // are resolved. The body names an allowed model.
    const body = '{"model":"allowed"}';
    for (const [provider, raw, sent] of [
      [
        "gemini",
        "/v1beta/models/allowed/../denied:generateContent",
        "/v1beta/models/denied:generateContent",
      ],
      [
        "vertexai",
        "/v1/projects/p/locations/l/publishers/google/models/allowed/%2e%2e/denied:generateContent",
        "/v1/projects/p/locations/l/publishers/google/models/denied:generateContent",
      ],
      [
        "gemini",
        "/v1beta/x/../models/denied:generateContent",
        "/v1beta/models/denied:generateContent",
      ],
      [
        "gemini",
        "/v1beta/models/allowed%2f..%2fdenied:generateContent",
        "/v1beta/models/allowed%2f..%2fdenied:generateContent",
      ],
      [
        "openai",
        "/v1/../openai/deployments/denied/chat/completions?api-version=1",
        "/openai/deployments/denied/chat/completions",
      ],
      [
        "azure",
        "/openai/deployments/allowed/./../denied/chat/completions",
        "/openai/deployments/denied/chat/completions",
      ],
      ["bedrock", "/model/allowed/../denied/invoke", "/model/denied/invoke"],
      ["bedrock", "/x/%2E%2E/model/denied/invoke", "/model/denied/invoke"],
      ["bedrock", "/model/allowed%2F..%2Fdenied/invoke", "/model/allowed%2F..%2Fdenied/invoke"],
    ] as const) {
      expect(upstreamModel(body, sent, provider, raw), raw).toBeUndefined();
    }
    // Clean paths still name their model.
    expect(
      upstreamModel(
        body,
        "/v1beta/models/denied:generateContent",
        "gemini",
        "/v1beta/models/denied:generateContent",
      ),
    ).toBe("denied");
    expect(
      upstreamModel(
        body,
        "/openai/deployments/d/chat/completions",
        "openai",
        "/openai/deployments/d/chat/completions",
      ),
    ).toBe("d");
  });

  it("checks Azure's deployment from the path, not the body's model (P1)", () => {
    // The inbound route is the URL sent without an upstream base prefix.
    const azure = (body: string, upstreamPath: string) =>
      upstreamModel(body, upstreamPath, "azure", upstreamPath.replace(/^\/prefix/, ""));
    expect(
      azure(
        '{"model":"gpt-4o"}',
        "/openai/deployments/gpt-5-pro-expensive/chat/completions?api-version=2024-10-21",
      ),
    ).toBe("gpt-5-pro-expensive");
    expect(azure('{"model":"gpt-4o"}', "/prefix/openai/deployments/emb-large/embeddings")).toBe(
      "emb-large",
    );
    // An encoded or backslashed deployment is no model, so an allowlist denies it.
    expect(azure('{"model":"gpt-4o"}', "/openai/deployments/gpt-4o%2F..x/chat/completions")).toBe(
      undefined,
    );
    expect(azure('{"model":"gpt-4o"}', "/openai/deployments/a\\b/chat/completions")).toBe(
      undefined,
    );
    // Every deployment route, not only chat and embeddings: Azure runs the
    // deployment on each of them. The provider is the one the route proxies
    // to (images, audio and responses go out under "openai").
    const route = (operation: string, provider: string, body: string | Buffer) =>
      upstreamModel(
        body,
        `/openai/deployments/expensive/${operation}?api-version=2024-10-21`,
        provider,
        `/openai/deployments/expensive/${operation}?api-version=2024-10-21`,
      );
    for (const operation of [
      "images/generations",
      "images/edits",
      "audio/speech",
      "audio/transcriptions",
      "audio/translations",
      "completions",
      "responses",
    ]) {
      expect(route(operation, "openai", '{"model":"allowed"}'), operation).toBe("expensive");
    }
    expect(route("audio/transcriptions", "openai", Buffer.from("--b\r\n"))).toBe("expensive");
    // The inbound route decides; the deployment is read from the URL sent.
    expect(
      upstreamModel(
        '{"model":"allowed"}',
        "/prefix/openai/deployments/expensive/images/generations",
        "openai",
        "/openai/deployments/expensive/images/generations",
      ),
    ).toBe("expensive");
    // Azure routes by the first deployment segment of the route; a later one is
    // part of the operation path.
    const nested = "/openai/deployments/first/x/openai/deployments/second/images/generations";
    expect(upstreamModel('{"model":"allowed"}', nested, "openai", nested)).toBe("first");
    // A URL sent that does not end in the route's operation has no model.
    expect(
      upstreamModel(
        '{"model":"allowed"}',
        "/openai/deployments/expensive/images/edits",
        "openai",
        "/openai/deployments/expensive/images/generations",
      ),
    ).toBeUndefined();
    // A non-Azure route keeps the body model.
    expect(
      upstreamModel(
        '{"model":"allowed"}',
        "/v1/images/generations",
        "openai",
        "/v1/images/generations",
      ),
    ).toBe("allowed");
    // The allowlist decision: the deployment, not the body model, decides.
    const g = gate();
    const denied = attached(g, "m", { upstream: true, models: ["gpt-4o"] });
    expect(
      admitUpstream(denied.req, {
        provider: "azure",
        model: azure('{"model":"gpt-4o"}', "/openai/deployments/gpt-5-pro/chat/completions"),
      }),
    ).toMatchObject({ ok: false, denial: { kind: "model", status: 404 } });
  });

  it("reads Bedrock's modelId from the path sent, decoded once (F2)", () => {
    const bedrock = (upstreamPath: string) =>
      upstreamModel("{}", upstreamPath, "bedrock", upstreamPath.replace(/^\/prefix/, ""));
    const id = "anthropic.claude-3-haiku-20240307-v1:0";
    for (const op of ["invoke", "invoke-with-response-stream", "converse", "converse-stream"]) {
      expect(bedrock(`/model/${encodeURIComponent(id)}/${op}`)).toBe(id);
    }
    // Behind an upstream base with a path prefix, and with a query.
    expect(bedrock(`/prefix/model/${encodeURIComponent(id)}/invoke?x=1`)).toBe(id);
    // An ARN's "/" arrives as %2F and is decoded with the rest.
    const arn = "arn:aws:bedrock:us-east-1:123:inference-profile/us.anthropic.claude";
    expect(bedrock(`/model/${encodeURIComponent(arn)}/converse`)).toBe(arn);
    // Still encoded or backslashed after one decode: no model.
    expect(bedrock("/model/anthropic.claude%2525/invoke")).toBeUndefined();
    expect(bedrock("/model/anthropic%5Cclaude/invoke")).toBeUndefined();
    expect(bedrock("/model/%E0%A4%A/invoke")).toBeUndefined();
    // Any other Bedrock route has no model; a body `model` is not Bedrock's.
    expect(bedrock("/model/x/unknown-op")).toBeUndefined();
    expect(
      upstreamModel('{"model":"body"}', "/model/x/other", "bedrock", "/model/x/other"),
    ).toBeUndefined();
  });

  it("counts Gemini Interactions as the gemini provider in a provider allowlist (P6)", () => {
    const g = gate();
    const interactions = { provider: "gemini-interactions", model: "gemini-2.5-flash" };
    expect(
      admitUpstream(attached(g, "g", { upstream: true, providers: ["gemini"] }).req, interactions),
    ).toMatchObject({ ok: true });
    expect(
      admitUpstream(attached(g, "o", { upstream: true, providers: ["openai"] }).req, interactions),
    ).toMatchObject({ ok: false, denial: { kind: "provider", status: 403 } });
  });

  it("denies upstream:false, unlisted providers and unlisted models", () => {
    const g = gate();
    expect(admitUpstream(attached(g, "o", { upstream: false }).req, M)).toMatchObject({
      ok: false,
      denial: { kind: "upstream", status: 403 },
    });
    expect(
      admitUpstream(attached(g, "c", { upstream: true, providers: ["anthropic"] }).req, M),
    ).toMatchObject({
      ok: false,
      denial: { kind: "provider", status: 403 },
    });
    expect(
      admitUpstream(attached(g, "c", { upstream: true, models: ["gpt-5.4-mini"] }).req, M),
    ).toMatchObject({
      ok: false,
      denial: { kind: "model", status: 404 },
    });
  });

  it("admits everything when no context is attached (nothing configured)", () => {
    const { req } = pair();
    expect(getSecurityContext(req)).toBeUndefined();
    expect(admitUpstream(req, M)).toEqual({ ok: true });
  });

  it("marks only upstream:false requests as no-upstream, with no other strict effect", () => {
    const g = gate();
    const a = attached(g, "o", { upstream: false });
    const b = attached(g, "c", OPEN);
    expect(hasNoUpstreamPolicy(a.req.headers)).toBe(true);
    expect(hasNoUpstreamPolicy(b.req.headers)).toBe(false);
    const decisions = resolveRequestDecisions(false, a.req.headers);
    // Not a strict miss: the key takes the "no upstream" path, as a server
    // with no upstream configured answers any key.
    expect(decisions.fixtureMiss).toBe(false);
    expect(decisions.upstream).toBe(false);
    expect(decisions.strict).toBe(false);
    expect(decisions.reasoningSuppression).toBe(false);
    expect(decisions.thinkingRejection).toBe(false);
    expect(decisions.samplingRejection).toBe(false);
    expect(decisions.mcpRecordingStrict).toBe(false);
    expect(decisions.strictOverride).toBeUndefined();
  });
});

describe("upstream gate: a key with no policy entry fails closed (H3)", () => {
  it("an accepted key whose entry is missing gets no upstream, never the unrestricted policy", () => {
    const g = gate();
    // `keys` and `entries` out of step: key 1 has no entry.
    const policy = {
      enabled: true,
      keys: [Buffer.from("a-secret"), Buffer.from("b-secret")],
      entries: [{ id: "a", named: true, fingerprint: "fa", policy: { upstream: true, rpm: 5 } }],
    };
    const { req, res } = pair();
    attachSecurityContext(g, policy, 1, req, res, "1.2.3.4");
    expect(hasNoUpstreamPolicy(req)).toBe(true);
    expect(admitUpstream(req, M)).toMatchObject({ ok: false, denial: { kind: "upstream" } });
    // The entry that exists still applies.
    const ok = pair();
    attachSecurityContext(g, policy, 0, ok.req, ok.res, "1.2.3.4");
    expect(getSecurityContext(ok.req)).toMatchObject({ keyId: "a", policy: { rpm: 5 } });
    expect(admitUpstream(ok.req, M).ok).toBe(true);
  });

  it("with inbound auth off, a request is unrestricted (no key, no entry)", () => {
    const g = gate();
    const { req, res } = pair();
    attachSecurityContext(g, { enabled: false, keys: [], entries: [] }, undefined, req, res, "ip");
    expect(getSecurityContext(req)).toMatchObject({ keyId: null, policy: { upstream: true } });
    expect(admitUpstream(req, M).ok).toBe(true);
  });
});

describe("upstream gate: limits", () => {
  it("allows rpm requests per key per minute, then denies with retry-after", () => {
    let now = 60_000 * 100 + 15_000;
    const g = gate([], () => now);
    const policy = { upstream: true, rpm: 3 };
    const results = Array.from({ length: 5 }, () => admitUpstream(attached(g, "k", policy).req, M));
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false, false]);
    expect(results[3]).toMatchObject({
      ok: false,
      denial: { kind: "rpm", status: 429, retryAfterSeconds: 45 },
    });
    now += 60_000;
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
  });

  it("keys are limited independently", () => {
    const g = gate();
    const policy = { upstream: true, rpm: 1 };
    expect(admitUpstream(attached(g, "a", policy).req, M).ok).toBe(true);
    expect(admitUpstream(attached(g, "b", policy).req, M).ok).toBe(true);
    expect(admitUpstream(attached(g, "a", policy).req, M).ok).toBe(false);
  });

  it("a concurrency denial does not spend an rpm slot", () => {
    const g = gate();
    const policy = { upstream: true, rpm: 2, concurrency: 1 };
    const first = attached(g, "k", policy);
    expect(admitUpstream(first.req, M).ok).toBe(true);
    expect(admitUpstream(attached(g, "k", policy).req, M)).toMatchObject({
      ok: false,
      denial: { kind: "concurrency" },
    });
    first.res.emit("close");
    settleUpstream(first.req);
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
  });

  it("holds a concurrency slot until BOTH res 'close' and upstream settled", () => {
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const tryAgain = () => admitUpstream(attached(g, "k", policy).req, M).ok;
    // Client closes first: the slot stays held while upstream runs.
    const a = attached(g, "k", policy);
    expect(admitUpstream(a.req, M).ok).toBe(true);
    a.res.emit("close");
    expect(tryAgain()).toBe(false);
    settleUpstream(a.req);
    // Upstream settles first: the slot stays held until res 'close'.
    const b = attached(g, "k", policy);
    expect(admitUpstream(b.req, M).ok).toBe(true);
    settleUpstream(b.req);
    expect(tryAgain()).toBe(false);
    b.res.emit("close");
    expect(tryAgain()).toBe(true);
  });

  it("holds the slot until the last of two admitted egresses settles after the response closed", () => {
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const a = attached(g, "k", policy);
    // Two egresses on one request, both in flight when the response closes.
    expect(admitUpstream(a.req, M).ok).toBe(true);
    expect(admitUpstream(a.req, M).ok).toBe(true);
    a.res.emit("close");
    // One settles; the other (an upload, say) is still in flight: the slot stays held.
    settleUpstream(a.req);
    expect(admitUpstream(attached(g, "k", policy).req, M)).toMatchObject({
      ok: false,
      denial: { kind: "concurrency" },
    });
    // The last one settles: only now is the slot free.
    settleUpstream(a.req);
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
  });

  it("charges limits once per request even when several upstream calls share it", () => {
    const g = gate();
    const p = attached(g, "k", { upstream: true, rpm: 1 });
    expect(admitUpstream(p.req, M).ok).toBe(true);
    expect(admitUpstream(p.req, M).ok).toBe(true);
  });

  it("re-checks the provider and model allowlists on every egress of a request (A4)", () => {
    const g = gate();
    const p = attached(g, "k", {
      upstream: true,
      providers: ["openai"],
      models: ["m"],
      rpm: 1,
    });
    expect(admitUpstream(p.req, M).ok).toBe(true);
    expect(admitUpstream(p.req, { provider: "anthropic", model: "m" })).toMatchObject({
      ok: false,
      denial: { kind: "provider", status: 403 },
    });
    expect(admitUpstream(p.req, { provider: "openai", model: "other" })).toMatchObject({
      ok: false,
      denial: { kind: "model", status: 404 },
    });
    // An allowed second egress shares the request's one rpm token.
    expect(admitUpstream(p.req, M).ok).toBe(true);
  });

  it("holds a core slot until upstream settles when the client closed before admission (A6)", async () => {
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const tryAgain = () => admitUpstream(attached(g, "k", policy).req, M).ok;
    // A real request whose client aborts: its response closes for real before
    // the gate admits it.
    let closedPair: { req: http.IncomingMessage; res: http.ServerResponse } | undefined;
    let client: net.Socket | undefined;
    let onClosed: () => void = () => {};
    const closed = new Promise<void>((resolve) => (onClosed = resolve));
    const server = http.createServer((req, res) => {
      g.attach(req, res, { keyId: "k", keyFingerprint: "f", policy }, "1.2.3.4");
      res.once("close", () => {
        closedPair = { req, res };
        onClosed();
      });
      client?.destroy();
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as net.AddressInfo).port;
      client = net.connect(port, "127.0.0.1", () => {
        client?.write("GET /v1/x HTTP/1.1\r\nHost: x\r\n\r\n");
      });
      client.on("error", () => {});
      // Bounded: a regression that never closes the response fails here, clearly.
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("the response never closed")), 2_000);
      });
      await Promise.race([closed, timedOut]);
    } finally {
      clearTimeout(timer);
      client?.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const a = closedPair!;
    expect(a.res.closed).toBe(true);
    expect(admitUpstream(a.req, M).ok).toBe(true);
    expect(tryAgain()).toBe(false);
    settleUpstream(a.req);
    expect(tryAgain()).toBe(true);
  });

  it("releases a slot first taken after the request already finished (R1)", () => {
    const lines: string[] = [];
    let now = 1_000_000;
    const g = gate(lines, () => now);
    const policy = { upstream: true, concurrency: 1 };
    const a = attached(g, "k", policy);
    // A backstop egress comes first, and the response closes: the request finishes.
    noteUpstreamEgress(a.req, M);
    a.res.emit("close");
    expect(lines).toHaveLength(1);
    // A core admission after that takes the key's one slot, then settles.
    expect(admitUpstream(a.req, M).ok).toBe(true);
    settleUpstream(a.req);
    now += 1_000;
    // The slot is free again, and the request still has exactly one line.
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
    expect(lines).toHaveLength(1);
  });

  it("releases the slot when the provider-key lookup throws after admission (R2)", async () => {
    // This pins one throw site: proxyAndRecord reads `record.providerKeys`
    // after admission (in the egress header build). proxyAndRecord has no seam
    // for injecting a throw at an arbitrary point after admission, so the
    // getter is the simplest real one. `slotHeldAtThrow` checks that ordering
    // on each run: if a refactor moves the read above admission, the test
    // fails on that check (re-point it at another post-admission read), not
    // silently. G3 pins the logger throw site the same way.
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const a = attached(g, "k", policy);
    a.req.method = "POST";
    a.req.url = "/v1/chat/completions";
    // Whether the key's one slot was held when the throw happened: proof that
    // the throw comes after admission.
    let slotHeldAtThrow: boolean | undefined;
    const record: RecordConfig = {
      providers: { openai: "http://127.0.0.1:9" },
      // Read inside the header build, after the gate admitted the request.
      get providerKeys(): RecordConfig["providerKeys"] {
        slotHeldAtThrow = !admitUpstream(attached(g, "k", policy).req, M).ok;
        throw new Error("provider key lookup failed");
      },
    };
    await expect(
      proxyAndRecord(
        a.req,
        a.res,
        { model: "m", messages: [{ role: "user", content: "x" }] },
        "openai",
        "/v1/chat/completions",
        [],
        { record, logger: new Logger() },
      ),
    ).rejects.toThrow("provider key lookup failed");
    expect(slotHeldAtThrow).toBe(true);
    a.res.emit("close");
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
  });

  it("a core egress admitted after the request's slot was released holds a fresh slot (G2)", () => {
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const tryAgain = () => admitUpstream(attached(g, "k", policy).req, M).ok;
    const a = attached(g, "k", policy);
    // Egress 1 runs to the end and the response closes: the slot is released.
    expect(admitUpstream(a.req, M).ok).toBe(true);
    settleUpstream(a.req);
    a.res.emit("close");
    // A later egress of the same request must hold the key's slot again.
    expect(admitUpstream(a.req, M).ok).toBe(true);
    expect(tryAgain()).toBe(false);
    // It is released when that egress settles.
    settleUpstream(a.req);
    expect(tryAgain()).toBe(true);
  });

  it("a later egress is refused when the key's slot is taken after the release (G2)", () => {
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const a = attached(g, "k", policy);
    expect(admitUpstream(a.req, M).ok).toBe(true);
    settleUpstream(a.req);
    a.res.emit("close");
    // Another request takes the key's one slot.
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
    expect(admitUpstream(a.req, M)).toMatchObject({
      ok: false,
      denial: { kind: "concurrency", status: 429 },
    });
  });

  it("releases the slot when the logger throws after the request was admitted (G3)", async () => {
    const g = gate();
    const policy = { upstream: true, concurrency: 1 };
    const a = attached(g, "k", policy);
    a.req.method = "POST";
    a.req.url = "/v1/chat/completions";
    const logger = new Logger();
    logger.warn = () => {
      throw new Error("logger failed");
    };
    await expect(
      proxyAndRecord(
        a.req,
        a.res,
        { model: "m", messages: [{ role: "user", content: "x" }] },
        "openai",
        "/v1/chat/completions",
        [],
        { record: { providers: { openai: "http://127.0.0.1:9" } }, logger },
      ),
    ).rejects.toThrow("logger failed");
    a.res.emit("close");
    expect(admitUpstream(attached(g, "k", policy).req, M).ok).toBe(true);
  });

  it("the egress backstop checks permission only: no rpm, concurrency or model accounting (A6)", () => {
    const g = gate();
    const policy = { upstream: true, rpm: 1, concurrency: 1, models: ["m"] };
    const target = new URL("http://upstream.test/v1/models");
    const egress = (p: ReturnType<typeof attached>) =>
      prepareEgressHeaders(p.req, target, "openai", "sk-configured", "http://upstream.test");
    // A core request holds the key's one slot and its one rpm token.
    const core = attached(g, "k", policy);
    expect(admitUpstream(core.req, M).ok).toBe(true);
    // A catalog-style egress on the same key still gets its credential.
    expect(egress(attached(g, "k", policy))).toBeDefined();
    expect(egress(attached(g, "k", policy))).toBeDefined();
    // Permission is still enforced: fixtures-only and provider-denied keys get none.
    expect(egress(attached(g, "o", { upstream: false }))).toBeUndefined();
    expect(egress(attached(g, "a", { upstream: true, providers: ["anthropic"] }))).toBeUndefined();
  });
});

describe("upstream gate: denials after headers were sent", () => {
  it("destroys the response and journals the denial as an aborted response (A5, R10)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = attached(g, "k", { upstream: true, providers: ["openai"] });
    p.req.method = "POST";
    p.req.url = "/v1/messages";
    expect(admitUpstream(p.req, M).ok).toBe(true);
    // The first egress already started the response.
    p.res.writeHead(200, { "Content-Type": "text/event-stream" });
    expect(p.res.headersSent).toBe(true);
    const journal = new Journal();
    const result = gateUpstreamHttp(p.req, p.res, {
      provider: "anthropic",
      model: "claude-x",
      pathname: "/v1/messages",
      journal,
    });
    expect(result).toEqual({ admitted: false, journaled: true });
    expect(p.res.destroyed).toBe(true);
    // The client got the 200 headers, then an aborted body: not a clean 403.
    expect(journal.getAll()).toMatchObject([
      {
        method: "POST",
        path: "/v1/messages",
        response: {
          status: 200,
          source: "internal",
          error: "provider_not_allowed",
          interrupted: true,
          interruptReason: "provider_not_allowed",
        },
      },
    ]);
    settleUpstream(p.req);
    p.res.emit("close");
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { event: "request", status: 200, reason: "provider_not_allowed", aborted: true },
    ]);
  });
});

describe("upstream gate: denials after the response ended (G5)", () => {
  it("journals the status the client got, as the access line does", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = attached(g, "k", { upstream: true, providers: ["openai"] });
    p.req.method = "POST";
    p.req.url = "/v1/messages";
    expect(admitUpstream(p.req, M).ok).toBe(true);
    noteUpstreamEgress(p.req, M);
    // The first egress already answered the client in full.
    p.res.writeHead(201, { "Content-Type": "application/json" });
    p.res.end("{}");
    settleUpstream(p.req);
    const journal = new Journal();
    const result = gateUpstreamHttp(p.req, p.res, {
      provider: "anthropic",
      model: "claude-x",
      pathname: "/v1/messages",
      journal,
    });
    expect(result).toEqual({ admitted: false, journaled: true });
    const [entry] = journal.getAll();
    expect(entry.response.status).toBe(201);
    expect(entry.response.error).toBe("provider_not_allowed");
    // The response finished: it was not cut off.
    expect(entry.response.interrupted).toBeUndefined();
    p.res.emit("close");
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { event: "request", status: 201, reason: "provider_not_allowed" },
    ]);
  });
});

describe("upstream gate: journal entries never carry a credential (R3)", () => {
  it("masks credential headers on a denial's journal entry", () => {
    const g = gate();
    const p = attached(g, "k", { upstream: true, rpm: 1 });
    p.req.method = "POST";
    p.req.url = "/v1/chat/completions";
    p.req.headers.authorization = "Bearer canary-r3-secret";
    p.req.headers["x-api-key"] = "canary-r3-secret";
    admitUpstream(attached(g, "k", { upstream: true, rpm: 1 }).req, M);
    const journal = new Journal();
    const result = gateUpstreamHttp(p.req, p.res, {
      ...M,
      pathname: "/v1/chat/completions",
      journal,
    });
    expect(result).toEqual({ admitted: false, journaled: true });
    const [entry] = journal.getAll();
    expect(entry.headers).toMatchObject({
      authorization: "[REDACTED]",
      "x-api-key": "[REDACTED]",
    });
    expect(JSON.stringify(journal.getAll())).not.toContain("canary-r3-secret");
  });
});

describe("upstream gate: denial bodies", () => {
  it("maps provider to wire: anthropic, gemini/vertex, interactions, ollama, bedrock, else openai", () => {
    expect(denialWire("anthropic")).toBe("messages");
    expect(denialWire("gemini")).toBe("gemini");
    expect(denialWire("vertexai")).toBe("gemini");
    expect(denialWire("gemini-interactions")).toBe("interactions");
    expect(denialWire("openai")).toBe("openai");
    expect(denialWire("ollama")).toBe("ollama");
    expect(denialWire("bedrock")).toBe("bedrock");
    expect(denialWire("cohere")).toBe("openai");
  });

  it("renders Ollama and Bedrock denials with those routes' own error writers (P4)", () => {
    const info = { provider: "ollama", model: "mistral" };
    const provider = { kind: "provider", status: 403 } as const;
    const model = { kind: "model", status: 404 } as const;
    const rpm = { kind: "rpm", status: 429, retryAfterSeconds: 7, limit: 1 } as const;
    // Ollama's client reads {"error":"<text>"}.
    expect(JSON.parse(renderUpstreamDenial(provider, info, "ollama").body)).toEqual({
      error: "provider_not_allowed: This API key may not use the ollama provider.",
    });
    expect(JSON.parse(renderUpstreamDenial(model, info, "ollama").body)).toEqual({
      error:
        "model_not_allowed: The model `mistral` does not exist or you do not have access to it.",
    });
    const ollama429 = renderUpstreamDenial(rpm, info, "ollama");
    expect(ollama429.headers).toEqual({ "Content-Type": "application/json", "retry-after": "7" });
    expect(JSON.parse(ollama429.body).error).toMatch(/^rate_limit_exceeded: Rate limit reached/);
    // The AWS SDK classifies by x-amzn-errortype.
    const bedrock = { provider: "bedrock", model: "anthropic.claude-3-haiku" };
    const types = [
      [provider, "AccessDeniedException"],
      [model, "ResourceNotFoundException"],
      [rpm, "ThrottlingException"],
    ] as const;
    for (const [denial, type] of types) {
      const out = renderUpstreamDenial(denial, bedrock, "bedrock");
      expect(out.status).toBe(denial.status);
      expect(out.headers["x-amzn-errortype"]).toBe(type);
      expect(JSON.parse(out.body)).toMatchObject({ __type: type });
    }
    expect(renderUpstreamDenial(rpm, bedrock, "bedrock").headers["retry-after"]).toBe("7");
  });

  it("names the route's API version in a Gemini or Vertex model denial (P5)", () => {
    const denial = { kind: "model", status: 404 } as const;
    const info = { provider: "vertexai", model: "gemini-1.5-pro" };
    const message = (pathname?: string) =>
      JSON.parse(renderUpstreamDenial(denial, info, "gemini", pathname).body).error.message;
    expect(
      message("/v1/projects/p/locations/us-central1/publishers/google/models/x:generateContent"),
    ).toBe(
      "models/gemini-1.5-pro is not found for API version v1, or is not supported for this API key.",
    );
    expect(
      message("/v1beta1/projects/p/locations/l/publishers/google/models/x:generateContent"),
    ).toMatch(/API version v1beta1,/);
    expect(message("/v1beta/models/x:generateContent")).toMatch(/API version v1beta,/);
    expect(message()).toMatch(/API version v1beta,/);
  });

  it("renders native 429 bodies with only retry-after added", () => {
    const denial = { kind: "rpm", status: 429, retryAfterSeconds: 7, limit: 60 } as const;
    const openai = renderUpstreamDenial(denial, M, "openai");
    expect(openai.headers).toEqual({ "Content-Type": "application/json", "retry-after": "7" });
    expect(JSON.parse(openai.body)).toMatchObject({
      error: { type: "requests", code: "rate_limit_exceeded" },
    });
    expect(JSON.parse(renderUpstreamDenial(denial, M, "gemini").body)).toMatchObject({
      error: { code: 429, status: "RESOURCE_EXHAUSTED" },
    });
    expect(JSON.parse(renderUpstreamDenial(denial, M, "interactions").body)).toMatchObject({
      error: { code: "RESOURCE_EXHAUSTED" },
    });
  });

  it("renders native 404 model-not-allowed bodies per wire; only Anthropic adds a request-id", () => {
    const denial = { kind: "model", status: 404 } as const;
    const info = { provider: "x", model: "gpt-9" };
    const render = (wire: Parameters<typeof renderUpstreamDenial>[2]) => {
      const out = renderUpstreamDenial(denial, info, wire);
      expect(out.status).toBe(404);
      const { "request-id": requestId, ...rest } = out.headers;
      expect(rest).toEqual({ "Content-Type": "application/json" });
      const body = JSON.parse(out.body);
      // Only the Anthropic wire carries a request id: header and body agree.
      if (wire === "messages") {
        expect(requestId).toMatch(/^req_[0-9A-Za-z]{24}$/);
        expect(body.request_id).toBe(requestId);
        delete body.request_id;
      } else {
        expect(requestId).toBeUndefined();
      }
      return body;
    };
    expect(render("openai")).toEqual({
      error: {
        message: "The model `gpt-9` does not exist or you do not have access to it.",
        type: "invalid_request_error",
        param: null,
        code: "model_not_found",
      },
    });
    expect(render("messages")).toEqual({
      type: "error",
      error: { type: "not_found_error", message: "model: gpt-9" },
    });
    expect(render("gemini")).toEqual({
      error: {
        code: 404,
        message:
          "models/gpt-9 is not found for API version v1beta, or is not supported for this API key.",
        status: "NOT_FOUND",
      },
    });
    expect(render("interactions")).toEqual({
      error: {
        code: "NOT_FOUND",
        message:
          "models/gpt-9 is not found for API version v1beta, or is not supported for this API key.",
      },
    });
  });

  it("renders native 403 permission bodies per wire", () => {
    const info = { provider: "openai", model: "m" };
    const upstreamOff = { kind: "upstream", status: 403 } as const;
    const provider = { kind: "provider", status: 403 } as const;
    expect(JSON.parse(renderUpstreamDenial(upstreamOff, info, "openai").body)).toEqual({
      error: {
        message: "This API key may not send requests upstream.",
        type: "invalid_request_error",
        param: null,
        code: "upstream_disabled",
      },
    });
    expect(JSON.parse(renderUpstreamDenial(provider, info, "openai").body)).toEqual({
      error: {
        message: "This API key may not use the openai provider.",
        type: "invalid_request_error",
        param: null,
        code: "provider_not_allowed",
      },
    });
    expect(JSON.parse(renderUpstreamDenial(provider, info, "messages").body)).toEqual({
      type: "error",
      error: { type: "permission_error", message: "This API key may not use the openai provider." },
      request_id: expect.stringMatching(/^req_/),
    });
    expect(JSON.parse(renderUpstreamDenial(provider, info, "gemini").body)).toEqual({
      error: {
        code: 403,
        message: "This API key may not use the openai provider.",
        status: "PERMISSION_DENIED",
      },
    });
    expect(JSON.parse(renderUpstreamDenial(provider, info, "interactions").body)).toEqual({
      error: {
        code: "PERMISSION_DENIED",
        message: "This API key may not use the openai provider.",
      },
    });
  });
});

describe("upstream gate: a programmatic accessLog is checked at startup", () => {
  const NOT_BOOLEAN: unknown[] = ["yes", "true", 1, 0, null, {}];
  const noAuth = () => resolveInboundAuth({ value: undefined, label: "options.auth" }).policy;
  const named = () =>
    resolveInboundAuth({
      value: { apiKeys: [], keys: [{ id: "k", secret: "k-secret" }] },
      label: "options.auth",
    }).policy;

  it.each(NOT_BOOLEAN)("createUpstreamGate rejects accessLog %j with a TypeError", (value) => {
    for (const policy of [noAuth(), named()]) {
      expect(() => createUpstreamGate(policy, { accessLog: value as boolean })).toThrow(TypeError);
      expect(() => createUpstreamGate(policy, { accessLog: value as boolean })).toThrow(
        `options.accessLog must be true or false, got ${JSON.stringify(value)}.`,
      );
    }
  });

  it.each(NOT_BOOLEAN)("createServer fails startup for accessLog %j", async (value) => {
    const options: MockServerOptions = { accessLog: value as boolean };
    await expect(createServer([], options)).rejects.toThrow(TypeError);
    await expect(createServer([], options)).rejects.toThrow(/^options\.accessLog must be true/);
  });

  it("undefined, true and false behave as before", async () => {
    expect(createUpstreamGate(noAuth(), {})).toBeUndefined();
    expect(createUpstreamGate(noAuth(), { accessLog: false })).toBeUndefined();
    expect(createUpstreamGate(noAuth(), { accessLog: true })?.accessLog).toBe(true);
    expect(createUpstreamGate(named(), {})?.accessLog).toBe(true);
    expect(createUpstreamGate(named(), { accessLog: false })?.accessLog).toBe(false);
    for (const accessLog of [undefined, true, false]) {
      const server = await createServer([], accessLog === undefined ? {} : { accessLog });
      await new Promise<void>((resolve) => server.server.close(() => resolve()));
    }
  });
});

describe("upstream gate: access log", () => {
  it("writes one line per upstream request when it finishes, without secrets", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = pair();
    p.req.method = "POST";
    p.req.url = "/v1/chat/completions?key=topsecret";
    g.attach(p.req, p.res, { keyId: "ci", keyFingerprint: "abc123", policy: OPEN }, "5.6.7.8");
    admitUpstream(p.req, { provider: "openai", model: "gpt-4" });
    noteUpstreamEgress(p.req, { provider: "openai", model: "gpt-4" });
    expect(lines).toHaveLength(0);
    p.res.writeHead(200);
    p.res.emit("close");
    settleUpstream(p.req);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      event: "request",
      ip: "5.6.7.8",
      keyId: "ci",
      keyFingerprint: "abc123",
      method: "POST",
      provider: "openai",
      model: "gpt-4",
      status: 200,
      upstream: true,
    });
    expect(lines[0]).not.toContain("topsecret");
  });

  it("logs status 0 and aborted for a response destroyed before its headers (R10)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = attached(g, "k", OPEN);
    expect(admitUpstream(p.req, M).ok).toBe(true);
    noteUpstreamEgress(p.req, M);
    settleUpstream(p.req);
    // No writeHead: the client never got a status.
    p.res.destroy();
    p.res.emit("close");
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { event: "request", status: 0, aborted: true, upstream: true },
    ]);
  });

  it("writes one line for a request whose first egress was admitted and a later one denied (R10)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = attached(g, "k", { upstream: true, providers: ["openai"] });
    expect(admitUpstream(p.req, M).ok).toBe(true);
    noteUpstreamEgress(p.req, M);
    settleUpstream(p.req);
    // A second egress, to a provider the key may not use, is answered with a 403.
    const second = gateUpstreamHttp(p.req, p.res, {
      provider: "anthropic",
      model: "claude-x",
      pathname: "/v1/messages",
    });
    expect(second).toEqual({ admitted: false, journaled: false });
    p.res.emit("close");
    // The line names the denied egress, not the admitted one (B3).
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      {
        event: "request",
        status: 403,
        reason: "provider_not_allowed",
        upstream: true,
        provider: "anthropic",
        model: "claude-x",
      },
    ]);
  });

  it("a deferred model denial names the denied model, not the last admitted one (B3)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = attached(g, "k", { upstream: true, models: ["allowed"] });
    expect(admitUpstream(p.req, { provider: "openai", model: "allowed" }).ok).toBe(true);
    noteUpstreamEgress(p.req, { provider: "openai", model: "allowed" });
    settleUpstream(p.req);
    gateUpstreamHttp(p.req, p.res, {
      provider: "openai",
      model: "denied",
      pathname: "/v1/chat/completions",
    });
    p.res.emit("close");
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { status: 404, reason: "model_not_allowed", provider: "openai", model: "denied" },
    ]);
  });

  it("writes one line per denied request, with the specific reason (A12)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    // The production entry point: admit, answer and log a denial.
    const deny = (keyId: string, policy: Parameters<typeof attached>[2]) => {
      const p = attached(g, keyId, policy);
      gateUpstreamHttp(p.req, p.res, { ...M, pathname: "/v1/chat/completions" });
      // A second egress of the same request adds no second denial line.
      gateUpstreamHttp(p.req, p.res, { ...M, pathname: "/v1/chat/completions" });
      return p;
    };
    deny("o", { upstream: false });
    deny("p", { upstream: true, providers: ["anthropic"] });
    deny("m", { upstream: true, models: ["other"] });
    deny("r", { upstream: true, rpm: 1 });
    deny("r", { upstream: true, rpm: 1 });
    deny("c", { upstream: true, concurrency: 1 });
    deny("c", { upstream: true, concurrency: 1 });
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { event: "request", status: 403, reason: "upstream_disabled", upstream: false },
      { event: "request", status: 403, reason: "provider_not_allowed", upstream: false },
      { event: "request", status: 404, reason: "model_not_allowed", upstream: false },
      { event: "limited", status: 429, reason: "rpm_limit", upstream: false },
      { event: "limited", status: 429, reason: "concurrency_limit", upstream: false },
    ]);
  });

  it("says upstream: true only when a request was actually sent (A11)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    // Admitted, but no provider credential: no upstream request was made.
    const unsent = attached(g, "k", OPEN);
    expect(admitUpstream(unsent.req, M).ok).toBe(true);
    settleUpstream(unsent.req);
    unsent.res.emit("close");
    const sent = attached(g, "k", OPEN);
    expect(admitUpstream(sent.req, M).ok).toBe(true);
    noteUpstreamEgress(sent.req, M);
    settleUpstream(sent.req);
    sent.res.emit("close");
    expect(lines.map((l) => JSON.parse(l).upstream)).toEqual([false, true]);
  });

  it("logs the provider and model of the request's last admitted egress (A4)", () => {
    const lines: string[] = [];
    const g = gate(lines);
    const p = attached(g, "k", OPEN);
    expect(admitUpstream(p.req, { provider: "openai", model: "a" }).ok).toBe(true);
    noteUpstreamEgress(p.req, { provider: "openai", model: "a" });
    settleUpstream(p.req);
    expect(admitUpstream(p.req, { provider: "anthropic", model: "b" }).ok).toBe(true);
    noteUpstreamEgress(p.req, { provider: "anthropic", model: "b" });
    settleUpstream(p.req);
    p.res.emit("close");
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { provider: "anthropic", model: "b", upstream: true },
    ]);
  });

  it("samples auth failures: reason, status, ip, route; one per IP per minute with a suppressed count", () => {
    const lines: string[] = [];
    let now = 0;
    const g = gate(lines, () => now);
    for (let i = 0; i < 5; i += 1)
      g.logAuthFailure("7.7.7.7", "/v1/chat/completions", 401, "invalid");
    expect(lines).toHaveLength(1);
    now += 61_000;
    g.logAuthFailure("7.7.7.7", "/v1/chat/completions", 401, "invalid");
    expect(lines).toHaveLength(2);
    const entry = JSON.parse(lines[1]);
    expect(entry).toMatchObject({ event: "auth_failure", reason: "invalid", suppressed: 4 });
    expect(Object.keys(entry).sort()).toEqual(
      ["event", "ip", "reason", "route", "status", "suppressed", "ts"].sort(),
    );
  });

  it("writes pending suppressed auth-failure counts when flushed at shutdown (R9)", () => {
    const lines: string[] = [];
    const now = 0;
    const g = gate(lines, () => now);
    for (let i = 0; i < 4; i += 1)
      g.logAuthFailure("7.7.7.7", "/v1/chat/completions", 401, "invalid");
    expect(lines).toHaveLength(1);
    // The window is still open: shutdown must not lose its 3 suppressed failures.
    g.flushAuthFailures();
    expect(lines.map((l) => JSON.parse(l))).toMatchObject([
      { event: "auth_failure", ip: "7.7.7.7" },
      { event: "auth_failure", ip: "7.7.7.7", status: 401, reason: "invalid", suppressed: 3 },
    ]);
    // Nothing is pending any more.
    g.flushAuthFailures();
    expect(lines).toHaveLength(2);
  });

  it("masks a ?key= credential in the route of suppressed and flushed auth-failure lines (H5)", () => {
    const CANARY = "AIza-canary-flushed-9f1c";
    const lines: string[] = [];
    let now = 0;
    const g = gate(lines, () => now);
    const route = `/v1beta/models/x:generateContent?key=${CANARY}`;
    // The sampler holds 256 characters: the cut falls inside the secret, after
    // its first 6 characters, and the name survives it.
    const long = `/v1beta/models/${"m".repeat(214)}:generateContent?key=${CANARY}`;
    expect(long.indexOf(CANARY)).toBe(250);
    for (let i = 0; i < 3; i += 1) g.logAuthFailure("8.8.8.8", route, 400, "invalid");
    for (let i = 0; i < 3; i += 1) g.logAuthFailure("9.9.9.9", long, 400, "invalid");
    // Both windows expire. The first IP's next failure carries its suppressed
    // count; the second IP's count is flushed as its own line.
    now += 10 * 60_000;
    g.logAuthFailure("8.8.8.8", route, 400, "invalid");
    // Shutdown flushes the rest.
    g.flushAuthFailures();
    const parsed = lines.map((l) => JSON.parse(l) as { route: string; suppressed?: number });
    expect(parsed.filter((l) => l.suppressed !== undefined)).toHaveLength(2);
    expect(lines.join("\n")).not.toContain(CANARY);
    expect(lines.join("\n")).not.toContain(CANARY.slice(0, 6));
    const withQuery = parsed.filter((l) => l.route.includes("?"));
    expect(withQuery).toHaveLength(4);
    for (const line of withQuery) expect(line.route).toMatch(/\?key=\[REDACTED\]$/);
  });
});
