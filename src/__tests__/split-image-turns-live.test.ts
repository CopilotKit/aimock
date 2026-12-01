import { afterEach, describe, expect, it } from "vitest";
import type { Fixture } from "../types.js";
import { isChatCompletionBody } from "../journal.js";
import { createServer, type ServerInstance } from "../server.js";
import { connectWebSocket, type WSTestClient } from "./ws-test-client.js";

const WS_PATH = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const PROMPT = "what is in this image";
const text = (t: string) => ({ role: "user", parts: [{ text: t }] });
const image = {
  role: "user",
  parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }],
};
const clientContent = (...turns: unknown[]) =>
  JSON.stringify({ clientContent: { turns, turnComplete: true } });

const fixtures: Fixture[] = [{ match: { userMessage: PROMPT }, response: { content: "A logo." } }];

let instance: ServerInstance | null = null;

afterEach(async () => {
  if (instance) {
    await new Promise<void>((resolve) => instance!.server.close(() => resolve()));
    instance = null;
  }
});

async function open(strict: boolean): Promise<WSTestClient> {
  instance = await createServer(fixtures, { strict });
  const ws = await connectWebSocket(instance.url, WS_PATH);
  ws.send(JSON.stringify({ setup: { model: "gemini-2.0-flash-exp" } }));
  await ws.waitForMessages(1);
  return ws;
}

function lastContents(): unknown[] {
  const body = instance!.journal.getLast()?.body;
  if (!isChatCompletionBody(body)) throw new Error("journal entry has no chat body");
  return body.messages.map((m) => m.content);
}

describe("Gemini Live: prompt split from its image", () => {
  it("matches the prompt when an image only turn follows it in one clientContent", async () => {
    const ws = await open(true);
    ws.send(clientContent(text(PROMPT), image));
    const raw = await ws.waitForMessages(3);
    expect(JSON.parse(raw[1]).serverContent.modelTurn.parts[0].text).toBe("A logo.");
    expect(lastContents()).toEqual([PROMPT, null]);
    ws.close();
  });

  it("matches the earlier prompt when the image arrives in its own clientContent", async () => {
    const ws = await open(true);
    ws.send(clientContent(text(PROMPT)));
    await ws.waitForMessages(3);
    ws.send(clientContent(image));
    const raw = await ws.waitForMessages(5);
    expect(JSON.parse(raw[3]).serverContent.modelTurn.parts[0].text).toBe("A logo.");
    expect(lastContents()).toEqual([PROMPT, "A logo.", null]);
    ws.close();
  });

  it.each([
    ["an explicit empty text part", { role: "user", parts: [{ text: "" }] }],
    ["an empty parts list", { role: "user", parts: [] }],
  ])("keeps %s as an empty string", async (_, turn) => {
    const ws = await open(false);
    ws.send(clientContent(turn, image));
    await ws.waitForMessages(2);
    expect(lastContents()).toEqual(["", null]);
    ws.close();
  });

  it("keeps the text of a turn that mixes text and an image", async () => {
    const ws = await open(true);
    ws.send(clientContent({ role: "user", parts: [...image.parts, { text: PROMPT }] }));
    await ws.waitForMessages(3);
    expect(lastContents()).toEqual([PROMPT]);
    ws.close();
  });
});
