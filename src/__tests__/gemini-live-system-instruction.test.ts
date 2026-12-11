import { afterEach, describe, expect, it } from "vitest";
import type { Fixture } from "../types.js";
import { isChatCompletionBody } from "../journal.js";
import { createServer, type ServerInstance } from "../server.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";

const WS_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const clientContent = (text: string) =>
  JSON.stringify({ clientContent: { turns: [{ role: "user", parts: [{ text }] }] } });

const fixtures: Fixture[] = [
  { match: { userMessage: "hello", systemMessage: "PIRATE" }, response: { content: "Arr!" } },
  { match: { userMessage: "hello" }, response: { content: "Hi." } },
];

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

async function open(setup: Record<string, unknown>): Promise<WSTestClient> {
  instance = await createServer(fixtures);
  const ws = await connectWebSocket(instance.url, WS_PATH);
  ws.send(JSON.stringify({ setup: { model: "gemini-2.0-flash-exp", ...setup } }));
  await ws.waitForMessages(1);
  return ws;
}

async function reply(ws: WSTestClient, text: string, count: number): Promise<string> {
  ws.send(clientContent(text));
  const raw = await ws.waitForMessages(count);
  return JSON.parse(raw[count - 2]).serverContent.modelTurn.parts[0].text;
}

function lastSystemMessages(): unknown[] {
  const body = instance!.journal.getLast()?.body;
  if (!isChatCompletionBody(body)) throw new Error("journal entry has no chat body");
  return body.messages.filter((m) => m.role === "system").map((m) => m.content);
}

describe("Gemini Live: setup.systemInstruction", () => {
  it("matches a systemMessage fixture from the setup systemInstruction", async () => {
    const ws = await open({ systemInstruction: { parts: [{ text: "You are a PIRATE." }] } });
    expect(await reply(ws, "hello", 3)).toBe("Arr!");
    expect(lastSystemMessages()).toEqual(["You are a PIRATE."]);
    ws.close();
  });

  it("accepts the snake_case system_instruction spelling", async () => {
    const ws = await open({ system_instruction: { parts: [{ text: "PIRATE" }] } });
    expect(await reply(ws, "hello", 3)).toBe("Arr!");
    ws.close();
  });

  it("joins text parts and skips null and non text parts, like generateContent", async () => {
    const ws = await open({
      systemInstruction: {
        role: "system",
        parts: [
          { text: "PIR" },
          null,
          { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
          { text: "ATE" },
        ],
      },
    });
    expect(await reply(ws, "hello", 3)).toBe("Arr!");
    expect(lastSystemMessages()).toEqual(["PIRATE"]);
    ws.close();
  });

  it("keeps the system message on every turn", async () => {
    const ws = await open({ systemInstruction: { parts: [{ text: "PIRATE" }] } });
    expect(await reply(ws, "hello", 3)).toBe("Arr!");
    expect(await reply(ws, "hello", 5)).toBe("Arr!");
    expect(lastSystemMessages()).toEqual(["PIRATE"]);
    ws.close();
  });

  it("uses only the setup text when a client turn also has the system role", async () => {
    const ws = await open({ systemInstruction: { parts: [{ text: "PIRATE" }] } });
    ws.send(
      JSON.stringify({
        clientContent: {
          turns: [
            { role: "system", parts: [{ text: "NINJA" }] },
            { role: "user", parts: [{ text: "hello" }] },
          ],
        },
      }),
    );
    const raw = await ws.waitForMessages(3);
    expect(JSON.parse(raw[1]).serverContent.modelTurn.parts[0].text).toBe("Arr!");
    expect(lastSystemMessages()).toEqual(["PIRATE"]);
    ws.close();
  });

  it.each([
    ["no systemInstruction", {}],
    ["a null systemInstruction", { systemInstruction: null }],
    ["a systemInstruction without parts", { systemInstruction: {} }],
    ["empty parts", { systemInstruction: { parts: [] } }],
    ["only non text parts", { systemInstruction: { parts: [{ inlineData: {} }] } }],
  ])("sends no system message for %s", async (_, setup) => {
    const ws = await open(setup);
    expect(await reply(ws, "hello", 3)).toBe("Hi.");
    expect(lastSystemMessages()).toEqual([]);
    ws.close();
  });

  it.each([
    ["a string", "PIRATE"],
    ["an array", [{ text: "PIRATE" }]],
    ["non array parts", { parts: { text: "PIRATE" } }],
  ])("ignores a systemInstruction that is %s and matches as before", async (_, value) => {
    const ws = await open({ systemInstruction: value });
    expect(await reply(ws, "hello", 3)).toBe("Hi.");
    expect(lastSystemMessages()).toEqual([]);
    ws.close();
  });
});
