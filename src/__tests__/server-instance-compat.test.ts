import { describe, it, expect, afterEach } from "vitest";
import { createServer, LLMock, type ServerInstance } from "../index.js";

// Code written before `requestHandler` existed builds a ServerInstance with
// only these members (for example a wrapper or a test double). It must still
// typecheck: `pnpm typecheck` fails here if a new member becomes required.
function handBuilt(instance: ServerInstance): ServerInstance {
  return {
    closeLiveSessions: instance.closeLiveSessions,
    server: instance.server,
    journal: instance.journal,
    url: instance.url,
    defaults: instance.defaults,
    videoStates: instance.videoStates,
    openRouterVideoJobs: instance.openRouterVideoJobs,
    veoVideoJobs: instance.veoVideoJobs,
    grokVideoJobs: instance.grokVideoJobs,
    bytePlusVideoJobs: instance.bytePlusVideoJobs,
  };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe("ServerInstance compatibility", () => {
  it("accepts a hand-built instance without requestHandler", async () => {
    const instance = await createServer([]);
    cleanup.push(() => new Promise<void>((resolve) => instance.server.close(() => resolve())));
    const copy = handBuilt(instance);
    expect(copy.url).toBe(instance.url);
    expect(copy.requestHandler).toBeUndefined();
    // createServer always sets it.
    expect(typeof instance.requestHandler).toBe("function");
  });
});

describe("LLMock.port with listen: false", () => {
  it("throws a clear error instead of parsing baseUrl", async () => {
    const mock = new LLMock({ listen: false, baseUrl: "http://localhost:3000/api/aimock" });
    await mock.start();
    cleanup.push(() => mock.stop());
    expect(() => mock.port).toThrow(/listen: false/);
  });

  it("throws a clear error when baseUrl is not set", async () => {
    const mock = new LLMock({ listen: false });
    await mock.start();
    cleanup.push(() => mock.stop());
    expect(() => mock.port).toThrow(/listen: false/);
  });

  it("still reports the bound port when listening", async () => {
    const mock = new LLMock();
    await mock.start();
    cleanup.push(() => mock.stop());
    expect(mock.port).toBe(Number(new URL(mock.url).port));
  });
});
