/**
 * RP6: `fetchFakesReport` must give up on a server that accepts the connection
 * but never answers, so a hung report does not stall the test's afterEach hook.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchFakesReport } from "../fakes-plugin.js";

describe("RP6: fetchFakesReport timeout", () => {
  let server: Server | null = null;

  afterEach(async () => {
    const closing = server;
    server = null;
    if (!closing) return;
    closing.closeAllConnections();
    await new Promise<void>((done) => closing.close(() => done()));
  });

  it("rejects when the server never replies", async () => {
    server = createServer(() => {
      // Accept the request and never answer.
    });
    await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
    const { port } = server.address() as AddressInfo;

    await expect(fetchFakesReport(`http://127.0.0.1:${port}`, "t1", null, 100)).rejects.toThrow(
      /no response from .* within 100ms/,
    );
  }, 5_000);
});
