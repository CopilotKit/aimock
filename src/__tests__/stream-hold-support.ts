/**
 * Shared helpers for the stream hold tests: a real HTTP client that records
 * every body byte as it arrives and whether the response ended, so a test can
 * assert what a held stream has (and has not) sent.
 */

import * as http from "node:http";

export interface OpenStream {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** Everything received so far. */
  text(): string;
  /** Whether the response ended (`end`) or was torn down (`close` before end). */
  ended(): boolean;
  closed(): boolean;
  /** Resolves when `predicate(text)` is true. Rejects after `timeoutMs`. */
  waitFor(predicate: (text: string) => boolean, timeoutMs?: number): Promise<void>;
  /** Resolves with the full body once the response ends or closes. */
  done: Promise<string>;
  destroy(): void;
}

/**
 * POST `body` as JSON to `url + path` and resolve once the response head
 * arrives. The body keeps streaming into the returned recorder.
 */
export function openStream(
  url: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const target = new URL(path, url);
    const payload = JSON.stringify(body);
    const req = http.request(
      target,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        let ended = false;
        let closed = false;
        const listeners = new Set<() => void>();
        const notify = (): void => {
          for (const listener of [...listeners]) listener();
        };
        let finish: (value: string) => void = () => {};
        const done = new Promise<string>((r) => {
          finish = r;
        });
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
          notify();
        });
        res.on("end", () => {
          ended = true;
          notify();
          finish(text);
        });
        res.on("close", () => {
          closed = true;
          notify();
          finish(text);
        });
        res.on("error", () => {});
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          text: () => text,
          ended: () => ended,
          closed: () => closed,
          waitFor: (predicate, timeoutMs = 3000) =>
            new Promise<void>((ok, fail) => {
              const check = (): void => {
                if (predicate(text)) {
                  listeners.delete(check);
                  clearTimeout(timer);
                  ok();
                }
              };
              const timer = setTimeout(() => {
                listeners.delete(check);
                fail(new Error(`waitFor timed out after ${timeoutMs}ms; received: ${text}`));
              }, timeoutMs);
              listeners.add(check);
              check();
            }),
          done,
          destroy: () => req.destroy(),
        });
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** POST a JSON body and read the whole response. */
export async function postJson(
  url: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const res = await fetch(url + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

/** The `data:` frames of an SSE body, in order. */
export function sseData(text: string): string[] {
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) =>
      block
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .join("\n"),
    )
    .filter((data) => data !== "");
}

/** Wait a short, fixed time so a stream that is not held would have moved on. */
export function settle(ms = 100): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
