import { describe, it, expect, afterEach } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, type ServerInstance } from "../server.js";
import { LLMock } from "../llmock.js";
import type { Fixture, Mountable } from "../types.js";

// An HTTP server the application already runs. Requests under each prefix go
// to that aimock instance's requestHandler, with the prefix removed.
async function hostServer(
  routes: Record<string, ServerInstance["requestHandler"]>,
  onHandled?: (res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(async (req, res) => {
    for (const [prefix, handler] of Object.entries(routes)) {
      if (req.url?.startsWith(prefix + "/")) {
        // createServer always sets requestHandler; the member is optional in the type.
        if (!handler) {
          res.writeHead(500).end("no requestHandler");
          return;
        }
        req.url = req.url.slice(prefix.length);
        await handler(req, res);
        onHandled?.(res);
        return;
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

function chat(url: string, content: string, stream = false): Promise<Response> {
  return fetch(`${url}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4o", stream, messages: [{ role: "user", content }] }),
  });
}

function fixture(userMessage: string, content: string): Fixture {
  return { match: { userMessage }, response: { content } };
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
}

async function handlerInstance(
  fixtures: Fixture[],
  options: Parameters<typeof createServer>[1] = {},
): Promise<ServerInstance> {
  const instance = await createServer(fixtures, { listen: false, ...options });
  cleanup.push(() => closeServer(instance.server));
  return instance;
}

describe("createServer with listen: false", () => {
  it("does not listen or take a port", async () => {
    const instance = await handlerInstance([], { port: 0 });
    expect(instance.server.listening).toBe(false);
    expect(instance.server.address()).toBeNull();
    expect(instance.url).toBe("");
  });

  it("reports baseUrl as its url", async () => {
    const instance = await handlerInstance([], { baseUrl: "http://localhost:3000/api/aimock" });
    expect(instance.url).toBe("http://localhost:3000/api/aimock");
  });

  it("replays a fixture through another server", async () => {
    const instance = await handlerInstance([fixture("hello", "Hi there!")]);
    const host = await hostServer({ "/mock": instance.requestHandler });
    cleanup.push(() => closeServer(host.server));

    const res = await chat(`${host.url}/mock`, "hello");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0].message.content).toBe("Hi there!");
    expect(instance.journal.getAll()).toHaveLength(1);
  });

  it("streams a fixture and resolves once the response has ended", async () => {
    const content = "A streamed reply that spans several chunks.";
    const instance = await handlerInstance([fixture("stream", content)], {
      chunkSize: 5,
      latency: 5,
    });
    const ended: boolean[] = [];
    const host = await hostServer({ "/mock": instance.requestHandler }, (res) =>
      ended.push(res.writableEnded),
    );
    cleanup.push(() => closeServer(host.server));

    const res = await chat(`${host.url}/mock`, "stream", true);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const events = (await res.text())
      .split("\n\n")
      .filter((e) => e.startsWith("data: ") && e !== "data: [DONE]")
      .map((e) => JSON.parse(e.slice(6)) as { choices: Array<{ delta: { content?: string } }> });
    expect(events.length).toBeGreaterThan(2);
    expect(events.map((e) => e.choices[0]?.delta.content ?? "").join("")).toBe(content);
    expect(ended).toEqual([true]);
  });

  it("keeps two instances in one server apart", async () => {
    const a = await handlerInstance([fixture("hello", "from A")]);
    const b = await handlerInstance([fixture("hello", "from B")]);
    const host = await hostServer({ "/a": a.requestHandler, "/b": b.requestHandler });
    cleanup.push(() => closeServer(host.server));

    const read = async (prefix: string) =>
      (
        (await (await chat(host.url + prefix, "hello")).json()) as {
          choices: Array<{ message: { content: string } }>;
        }
      ).choices[0].message.content;
    expect(await read("/a")).toBe("from A");
    expect(await read("/b")).toBe("from B");
    expect(await read("/a")).toBe("from A");
    expect(a.journal.getAll()).toHaveLength(2);
    expect(b.journal.getAll()).toHaveLength(1);

    // The control API acts on its own instance only.
    const reset = await fetch(`${host.url}/a/__aimock/reset/journal`, { method: "POST" });
    expect(reset.status).toBe(200);
    expect(a.journal.getAll()).toHaveLength(0);
    expect(b.journal.getAll()).toHaveLength(1);
  });

  it("gives mounts the baseUrl", async () => {
    const urls: string[] = [];
    const mount: Mountable = {
      handleRequest: async () => false,
      setBaseUrl: (url) => urls.push(url),
    };
    const instance = await createServer([], { listen: false, baseUrl: "http://app.test/x" }, [
      { path: "/agent", handler: mount },
    ]);
    cleanup.push(() => closeServer(instance.server));
    expect(urls).toEqual(["http://app.test/x/agent"]);
  });

  it("closes without error", async () => {
    const instance = await createServer([], { listen: false });
    await expect(closeServer(instance.server)).resolves.toBeUndefined();
  });
});

describe("LLMock with listen: false", () => {
  it("starts, serves through requestHandler and stops", async () => {
    const mock = new LLMock({ listen: false, baseUrl: "http://localhost:3000/api/aimock" });
    mock.onMessage("hello", { content: "Hi from LLMock" });
    expect(await mock.start()).toBe("http://localhost:3000/api/aimock");
    expect(mock.url).toBe("http://localhost:3000/api/aimock");

    const host = await hostServer({ "/mock": mock.requestHandler });
    cleanup.push(() => closeServer(host.server));
    const res = await chat(`${host.url}/mock`, "hello");
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0].message.content).toBe("Hi from LLMock");

    await mock.stop();
    expect(() => mock.requestHandler).toThrow("Server not started");
    // A stopped mock starts again.
    await mock.start();
    await mock.stop();
  });

  it("throws for requestHandler before start", () => {
    expect(() => new LLMock().requestHandler).toThrow("Server not started");
  });
});

describe("listening server (default)", () => {
  it("still listens and also exposes requestHandler", async () => {
    const instance = await createServer([fixture("hello", "direct")]);
    cleanup.push(() => closeServer(instance.server));
    expect(instance.server.listening).toBe(true);
    expect(instance.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const direct = (await (await chat(instance.url, "hello")).json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(direct.choices[0].message.content).toBe("direct");

    const host = await hostServer({ "/mock": instance.requestHandler });
    cleanup.push(() => closeServer(host.server));
    const viaHandler = (await (await chat(`${host.url}/mock`, "hello")).json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(viaHandler.choices[0].message.content).toBe("direct");
    expect(instance.journal.getAll()).toHaveLength(2);
  });

  it("ignores baseUrl", async () => {
    const instance = await createServer([], { baseUrl: "http://elsewhere.test" });
    cleanup.push(() => closeServer(instance.server));
    expect(instance.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it("still reports a second close as not running", async () => {
    const instance = await createServer([]);
    await closeServer(instance.server);
    await expect(closeServer(instance.server)).rejects.toMatchObject({
      code: "ERR_SERVER_NOT_RUNNING",
    });
  });
});
