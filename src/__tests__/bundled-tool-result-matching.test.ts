import { describe, it, expect, afterEach } from "vitest";
import type { ChatCompletionRequest, Fixture } from "../types.js";
import { bedrockToCompletionRequest } from "../bedrock.js";
import { converseToCompletionRequest } from "../bedrock-converse.js";
import { geminiToCompletionRequest } from "../gemini.js";
import { matchFixture } from "../router.js";
import { createServer, type ServerInstance } from "../server.js";

/**
 * A user turn that bundles tool results with text converts to the text first,
 * then one tool message per result (the /v1/messages order). The turn then ends
 * on its tool messages, so hasToolResult / toolCallId / toolResultContains
 * fixtures see the tool results of the turn.
 *
 * Converters covered:
 * - Bedrock invoke, Bedrock Converse, Gemini generateContent: converter output
 *   checked against matchFixture directly.
 * - Gemini Interactions (POST /v1beta/interactions): end to end over HTTP for
 *   Turn[] input (a role turn with text + function_result) and for a bare
 *   role-less bundle (text + function_result + code_execution_result, in both
 *   orders, and text + image + function_result), checking which fixture the
 *   server picks.
 */

const PAYLOAD = "bundled-payload-42";

interface Case {
  name: string;
  toolCallId: string;
  convert: () => ChatCompletionRequest;
}

const cases: Case[] = [
  {
    name: "Bedrock invoke",
    toolCallId: "toolu_1",
    convert: () =>
      bedrockToCompletionRequest(
        {
          messages: [
            { role: "user", content: "first question" },
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "toolu_1", name: "lookup", input: {} }],
            },
            {
              role: "user",
              content: [
                { type: "tool_result", tool_use_id: "toolu_1", content: PAYLOAD },
                { type: "text", text: "second question" },
              ],
            },
          ],
          max_tokens: 100,
        },
        "anthropic.claude-3-5-sonnet",
      ),
  },
  {
    name: "Bedrock Converse",
    toolCallId: "toolu_1",
    convert: () =>
      converseToCompletionRequest(
        {
          messages: [
            { role: "user", content: [{ text: "first question" }] },
            {
              role: "assistant",
              content: [{ toolUse: { toolUseId: "toolu_1", name: "lookup", input: {} } }],
            },
            {
              role: "user",
              content: [
                { toolResult: { toolUseId: "toolu_1", content: [{ text: PAYLOAD }] } },
                { text: "second question" },
              ],
            },
          ],
        },
        "anthropic.claude-3-5-sonnet",
      ),
  },
  {
    name: "Gemini HTTP",
    // No functionCall id on the wire → the converter derives this one.
    toolCallId: "call_gemini_lookup_0",
    convert: () =>
      geminiToCompletionRequest(
        {
          contents: [
            { role: "user", parts: [{ text: "first question" }] },
            { role: "model", parts: [{ functionCall: { name: "lookup", args: {} } }] },
            {
              role: "user",
              parts: [
                { functionResponse: { name: "lookup", response: { result: PAYLOAD } } },
                { text: "second question" },
              ],
            },
          ],
        },
        "gemini-2.0-flash",
        false,
      ),
  },
];

describe("bundled tool result + text: tool-result fixtures match", () => {
  it.each(cases)("$name: toolCallId and toolResultContains fixtures match", (c) => {
    const req = c.convert();

    const byId: Fixture = {
      match: { toolCallId: c.toolCallId },
      response: { content: "by id" },
    };
    const byPayload: Fixture = {
      match: { toolResultContains: PAYLOAD },
      response: { content: "by payload" },
    };

    expect(matchFixture([byId], req)).toBe(byId);
    expect(matchFixture([byPayload], req)).toBe(byPayload);
  });
});

describe("Gemini Interactions over HTTP: bundled tool result picks the hasToolResult fixture", () => {
  let instance: ServerInstance | null = null;

  afterEach(async () => {
    if (instance) {
      await new Promise<void>((resolve) => {
        instance!.server.close(() => resolve());
      });
      instance = null;
    }
  });

  // The false fixture comes first, so a misclassified turn selects it.
  const noToolResult: Fixture = {
    match: { hasToolResult: false },
    response: { content: "picked hasToolResult:false" },
  };
  const withToolResult: Fixture = {
    match: { hasToolResult: true },
    response: { content: "picked hasToolResult:true" },
  };

  async function postInteractions(input: unknown): Promise<string> {
    instance = await createServer([noToolResult, withToolResult]);
    const res = await fetch(`${instance.url}/v1beta/interactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gemini-2.5-flash", input, stream: false }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { output_text?: string };
    return body.output_text ?? "";
  }

  it("user turn with text + function_result selects the hasToolResult:true fixture", async () => {
    const text = await postInteractions([
      { role: "user", content: [{ type: "text", text: "first question" }] },
      {
        role: "model",
        content: [{ type: "function_call", id: "call_lookup_1", name: "lookup", arguments: {} }],
      },
      {
        role: "user",
        content: [
          { type: "function_result", call_id: "call_lookup_1", name: "lookup", result: PAYLOAD },
          { type: "text", text: "second question" },
        ],
      },
    ]);
    expect(text).toBe("picked hasToolResult:true");
  });

  it.each([
    ["text first", ["text", "function_result", "code_execution_result"]],
    ["results first", ["function_result", "code_execution_result", "text"]],
  ])(
    "bare content-block bundle (%s) selects the hasToolResult:true fixture",
    async (_label, order) => {
      const blocks: Record<string, object> = {
        text: { type: "text", text: "second question" },
        function_result: { type: "function_result", call_id: "c1", name: "lookup", result: "x" },
        code_execution_result: { type: "code_execution_result", call_id: "c2", result: PAYLOAD },
      };
      // The strict fixture needs the user text AND the code_execution_result as
      // the last tool message, so dropping either one leaves no fixture to match.
      instance = await createServer([
        noToolResult,
        {
          match: { userMessage: "second question", toolCallId: "c2", hasToolResult: true },
          response: { content: "picked hasToolResult:true" },
        },
      ]);
      const res = await fetch(`${instance.url}/v1beta/interactions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "gemini-2.5-flash",
          input: order.map((k) => blocks[k]),
          stream: false,
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { output_text?: string };
      expect(body.output_text).toBe("picked hasToolResult:true");
    },
  );

  it("role-less text + image + function_result selects the hasToolResult:true fixture", async () => {
    const text = await postInteractions([
      { type: "text", text: "second question" },
      { type: "image", data: "aGk=", mime_type: "image/png" },
      { type: "function_result", call_id: "call_lookup_1", name: "lookup", result: PAYLOAD },
    ]);
    expect(text).toBe("picked hasToolResult:true");
  });

  it("plain new user question with no tool result selects the hasToolResult:false fixture", async () => {
    const text = await postInteractions([
      { role: "user", content: [{ type: "text", text: "first question" }] },
      { role: "model", content: [{ type: "text", text: "first answer" }] },
      { role: "user", content: [{ type: "text", text: "second question" }] },
    ]);
    expect(text).toBe("picked hasToolResult:false");
  });
});
