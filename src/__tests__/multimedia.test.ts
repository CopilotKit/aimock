import { describe, test, expect } from "vitest";
import OpenAI, { toFile } from "openai";
import { LLMock } from "../llmock.js";

async function readSSEFrameTimes(
  response: Response,
): Promise<{ body: string; frameTimes: number[] }> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Expected an SSE response body");

  const decoder = new TextDecoder();
  let body = "";
  let pending = "";
  const frameTimes: number[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    body += chunk;
    pending += chunk;
    while (pending.includes("\n\n")) {
      const boundary = pending.indexOf("\n\n");
      pending = pending.slice(boundary + 2);
      frameTimes.push(Date.now());
    }
  }
  body += decoder.decode();
  return { body, frameTimes };
}

describe("image generation", () => {
  test("image generation returns fixture (OpenAI format)", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "a guitar", endpoint: "image" },
      response: {
        image: { url: "https://example.com/guitar.png", revisedPrompt: "a guitar on display" },
      },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "dall-e-3", prompt: "a guitar", n: 1 }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.data[0].url).toBe("https://example.com/guitar.png");
    expect(data.data[0].revised_prompt).toBe("a guitar on display");
    expect(typeof data.created).toBe("number");
    await mock.stop();
  });

  test("multiple images", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "guitars", endpoint: "image" },
      response: {
        images: [{ url: "https://example.com/1.png" }, { url: "https://example.com/2.png" }],
      },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "dall-e-3", prompt: "guitars", n: 2 }),
    });
    const data = await res.json();
    expect(data.data).toHaveLength(2);
    expect(data.data[0].url).toBe("https://example.com/1.png");
    expect(data.data[1].url).toBe("https://example.com/2.png");
    await mock.stop();
  });

  test("base64 image response", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "a cat", endpoint: "image" },
      response: { image: { b64Json: "iVBORw0KGgo=" } },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "dall-e-3", prompt: "a cat", response_format: "b64_json" }),
    });
    const data = await res.json();
    expect(data.data[0].b64_json).toBe("iVBORw0KGgo=");
    await mock.stop();
  });

  test("Gemini Imagen endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "a guitar", endpoint: "image" },
      response: { image: { b64Json: "iVBORw0KGgo=" } },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1beta/models/imagen-3.0-generate-002:predict`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instances: [{ prompt: "a guitar" }], parameters: { sampleCount: 1 } }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.predictions[0].bytesBase64Encoded).toBe("iVBORw0KGgo=");
    expect(data.predictions[0].mimeType).toBe("image/png");
    await mock.stop();
  });
});

describe("audio transcription", () => {
  test("gpt-transcribe returns a nonstreaming transcription", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: { transcription: { text: "Welcome", language: "english", duration: 2.5 } },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");

    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.text).toBe("Welcome");
    await mock.stop();
  });

  test("gpt-transcribe streams transcript delta and completion events", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: { transcription: { text: "Welcome" } },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");

    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    // Live `gpt-transcribe&stream=true` capture ends with the `[DONE]`
    // sentinel after `transcript.text.done`; clients that loop until it
    // otherwise never terminate.
    expect(await res.text()).toBe(
      'data: {"type":"transcript.text.delta","delta":"Welcome"}\n\n' +
        'data: {"type":"transcript.text.done","text":"Welcome"}\n\n' +
        "data: [DONE]\n\n",
    );
    await mock.stop();
  });

  test("gpt-transcribe stream schedules fixture chunks across separate SSE frames", async () => {
    const mock = new LLMock({ port: 0, chunkSize: 2, latency: 40 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: { transcription: { text: "abcdef" } },
      chunkSize: 2,
      latency: 40,
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");

    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });

    const { body, frameTimes } = await readSSEFrameTimes(res);
    const deltas = [...body.matchAll(/"type":"transcript\.text\.delta","delta":"([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(deltas).toEqual(["ab", "cd", "ef"]);
    // 3 delta frames + transcript.text.done + the terminal [DONE] sentinel.
    expect(frameTimes).toHaveLength(5);
    expect(body.endsWith("data: [DONE]\n\n")).toBe(true);
    expect(frameTimes[1] - frameTimes[0]).toBeGreaterThanOrEqual(20);
    expect(frameTimes[2] - frameTimes[1]).toBeGreaterThanOrEqual(20);
    await mock.stop();
  });

  test("gpt-transcribe stream records fixture truncation before its done event", async () => {
    const mock = new LLMock({ port: 0, chunkSize: 2, latency: 1 });
    mock.addFixture({
      match: { endpoint: "transcription", model: "gpt-transcribe" },
      response: { transcription: { text: "abcdefgh" } },
      chunkSize: 2,
      truncateAfterChunks: 2,
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");
    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      body: formData,
    });

    await expect(res.text()).rejects.toThrow();
    expect(mock.journal.getLast()).toMatchObject({
      response: { interrupted: true, interruptReason: "truncateAfterChunks" },
    });
    await mock.stop();
  });

  test("whisper-1 keeps its JSON response when stream is requested", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: { transcription: { text: "Legacy transcript" } },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "whisper-1");
    formData.append("stream", "true");

    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });

    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ text: "Legacy transcript" });
    await mock.stop();
  });

  test("gpt-transcribe stream errors remain JSON in strict mode", async () => {
    const mock = new LLMock({ port: 0, strict: true });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");

    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });

    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({
      error: { code: "no_fixture_match", type: "invalid_request_error" },
    });
    await mock.stop();
  });

  test("gpt-transcribe stream no-match remains a non-strict 404 JSON error", async () => {
    const mock = new LLMock({ port: 0 });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");
    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      body: formData,
    });

    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({
      error: { code: "no_fixture_match", type: "invalid_request_error" },
    });
    await mock.stop();
  });

  test("gpt-transcribe stream ErrorResponse remains JSON", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription", model: "gpt-transcribe" },
      response: {
        error: { message: "Audio quota exhausted", type: "rate_limit_error", code: "quota" },
        status: 429,
      },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");
    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      body: formData,
    });

    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({
      error: { message: "Audio quota exhausted", type: "rate_limit_error", code: "quota" },
    });
    await mock.stop();
  });

  test("verbose transcription includes words and segments", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: {
        transcription: {
          text: "Welcome",
          language: "english",
          duration: 2.5,
          words: [{ word: "Welcome", start: 0.0, end: 0.5 }],
          segments: [{ id: 0, text: "Welcome", start: 0.0, end: 2.5 }],
        },
      },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"]), "test.wav");
    formData.append("model", "whisper-1");
    formData.append("response_format", "verbose_json");

    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });
    const data = await res.json();
    expect(data.task).toBe("transcribe");
    expect(data.words).toHaveLength(1);
    expect(data.segments).toHaveLength(1);
    await mock.stop();
  });
});

describe("audio translation", () => {
  test("translation returns text", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "translation" },
      response: { transcription: { text: "Hello world", language: "english", duration: 3.0 } },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "whisper-1");

    const res = await fetch(`${mock.url}/v1/audio/translations`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.text).toBe("Hello world");
    await mock.stop();
  });

  test("translation keeps its JSON response when gpt-transcribe requests stream", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "translation" },
      response: { transcription: { text: "Translated" } },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"], { type: "audio/wav" }), "test.wav");
    formData.append("model", "gpt-transcribe");
    formData.append("stream", "true");

    const res = await fetch(`${mock.url}/v1/audio/translations`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });

    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ text: "Translated" });
    await mock.stop();
  });

  test("verbose translation includes task=translate", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "translation" },
      response: {
        transcription: {
          text: "Hello world",
          language: "english",
          duration: 3.0,
          words: [{ word: "Hello", start: 0.0, end: 0.3 }],
          segments: [{ id: 0, text: "Hello world", start: 0.0, end: 3.0 }],
        },
      },
    });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"]), "test.wav");
    formData.append("model", "whisper-1");
    formData.append("response_format", "verbose_json");

    const res = await fetch(`${mock.url}/v1/audio/translations`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: formData,
    });
    const data = await res.json();
    expect(data.task).toBe("translate");
    expect(data.words).toHaveLength(1);
    expect(data.segments).toHaveLength(1);
    await mock.stop();
  });

  test("onTranslation creates fixture with correct endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.onTranslation({ transcription: { text: "translated text" } });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["audio"]), "test.wav");
    formData.append("model", "whisper-1");
    const res = await fetch(`${mock.url}/v1/audio/translations`, {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: formData,
    });
    expect((await res.json()).text).toBe("translated text");
    await mock.stop();
  });

  test("translation and transcription fixtures do not cross-match", async () => {
    const mock = new LLMock({ port: 0 });
    mock.onTranscription({ transcription: { text: "transcribed" } });
    mock.onTranslation({ transcription: { text: "translated" } });
    await mock.start();

    const makeForm = () => {
      const formData = new FormData();
      formData.append("file", new Blob(["audio"]), "test.wav");
      formData.append("model", "whisper-1");
      return formData;
    };

    const transcriptionRes = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: makeForm(),
    });
    expect((await transcriptionRes.json()).text).toBe("transcribed");

    const translationRes = await fetch(`${mock.url}/v1/audio/translations`, {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: makeForm(),
    });
    expect((await translationRes.json()).text).toBe("translated");

    await mock.stop();
  });
});

describe("video generation", () => {
  test("video creation and status check", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "a guitar", endpoint: "video" },
      response: {
        video: { id: "vid_123", status: "completed", url: "https://example.com/video.mp4" },
      },
    });
    await mock.start();

    // Create
    const create = await fetch(`${mock.url}/v1/videos`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "sora-2", prompt: "a guitar" }),
    });
    const job = await create.json();
    expect(job.id).toBe("vid_123");
    expect(job.status).toBe("completed");

    // Status check
    const status = await fetch(`${mock.url}/v1/videos/vid_123`, {
      headers: { Authorization: "Bearer test" },
    });
    const result = await status.json();
    expect(result.status).toBe("completed");
    expect(result.url).toBe("https://example.com/video.mp4");
    await mock.stop();
  });

  test("video processing returns minimal response then status on GET", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "slow motion", endpoint: "video" },
      response: {
        video: { id: "vid_456", status: "processing", url: "https://example.com/slow.mp4" },
      },
    });
    await mock.start();

    const create = await fetch(`${mock.url}/v1/videos`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "sora-2", prompt: "slow motion" }),
    });
    const job = await create.json();
    expect(job.id).toBe("vid_456");
    expect(job.status).toBe("processing");
    expect(job.url).toBeUndefined();

    const status = await fetch(`${mock.url}/v1/videos/vid_456`, {
      headers: { Authorization: "Bearer test" },
    });
    const result = await status.json();
    expect(result.id).toBe("vid_456");
    expect(result.status).toBe("processing");
    await mock.stop();
  });

  test("video status 404 for unknown id", async () => {
    const mock = new LLMock({ port: 0 });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/videos/unknown`, {
      headers: { Authorization: "Bearer test" },
    });
    expect(res.status).toBe(404);
    await mock.stop();
  });

  test("video creation parses multipart/form-data body (OpenAI SDK 6.28.0+)", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "a guitar", endpoint: "video" },
      response: {
        video: { id: "vid_mp", status: "completed", url: "https://example.com/video.mp4" },
      },
    });
    await mock.start();

    // The OpenAI SDK (>=6.28.0) sends videos.create as multipart/form-data.
    // `fetch` sets the multipart Content-Type (with boundary) automatically.
    const form = new FormData();
    form.set("model", "sora-2");
    form.set("prompt", "a guitar");
    form.set("seconds", "8");
    const create = await fetch(`${mock.url}/v1/videos`, {
      method: "POST",
      headers: { Authorization: "Bearer test" },
      body: form,
    });
    const job = await create.json();
    expect(job.id).toBe("vid_mp");
    expect(job.status).toBe("completed");
    await mock.stop();
  });
});

describe("convenience methods", () => {
  test("onImage creates fixture with correct endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.onImage("sunset", { image: { url: "sunset.png" } });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ prompt: "sunset" }),
    });
    expect((await res.json()).data[0].url).toBe("sunset.png");
    await mock.stop();
  });

  test("onSpeech creates fixture with correct endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.onSpeech("hello", { audio: "AAAA", format: "mp3" });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ input: "hello", model: "tts-1", voice: "alloy" }),
    });
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    await mock.stop();
  });

  test("onTranscription creates fixture with correct endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.onTranscription({ transcription: { text: "hello world" } });
    await mock.start();

    const formData = new FormData();
    formData.append("file", new Blob(["audio"]), "test.wav");
    formData.append("model", "whisper-1");
    const res = await fetch(`${mock.url}/v1/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: "Bearer t" },
      body: formData,
    });
    expect((await res.json()).text).toBe("hello world");
    await mock.stop();
  });

  test("onVideo creates fixture with correct endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.onVideo("dancing", { video: { id: "v1", status: "completed", url: "dance.mp4" } });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/videos`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ prompt: "dancing" }),
    });
    expect((await res.json()).id).toBe("v1");
    await mock.stop();
  });
});

describe("X-Test-Id isolation", () => {
  test("X-Test-Id works for image endpoint", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "g", endpoint: "image", sequenceIndex: 0 },
      response: { image: { url: "1.png" } },
    });
    mock.addFixture({
      match: { userMessage: "g", endpoint: "image", sequenceIndex: 1 },
      response: { image: { url: "2.png" } },
    });
    await mock.start();

    const req = (testId: string) =>
      fetch(`${mock.url}/v1/images/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer t",
          "X-Test-Id": testId,
        },
        body: JSON.stringify({ model: "dall-e-3", prompt: "g" }),
      }).then((r) => r.json());

    const [a, b] = await Promise.all([req("A"), req("B")]);
    expect(a.data[0].url).toBe("1.png");
    expect(b.data[0].url).toBe("1.png"); // both get sequenceIndex 0

    await mock.stop();
  });
});

describe("endpoint cross-matching prevention", () => {
  test("image fixture does not match chat request", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "guitar", endpoint: "image" },
      response: { image: { url: "img.png" } },
    });
    mock.addFixture({
      match: { userMessage: "guitar" },
      response: { content: "Chat about guitars" },
    });
    await mock.start();

    // Chat request should NOT match the image fixture
    const chat = await fetch(`${mock.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "guitar" }],
        stream: false,
      }),
    });
    const chatData = await chat.json();
    expect(chatData.choices[0].message.content).toBe("Chat about guitars");

    // Image request should match the image fixture
    const img = await fetch(`${mock.url}/v1/images/generations`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ model: "dall-e-3", prompt: "guitar" }),
    });
    const imgData = await img.json();
    expect(imgData.data[0].url).toBe("img.png");

    await mock.stop();
  });
});

describe("endpoint backfill on existing handlers", () => {
  test("fixture with endpoint: chat matches chat completions", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "hello", endpoint: "chat" },
      response: { content: "Hi there" },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "hello" }],
        stream: false,
      }),
    });
    const data = await res.json();
    expect(data.choices[0].message.content).toBe("Hi there");
    await mock.stop();
  });

  test("fixture with endpoint: embedding matches embeddings", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { inputText: "test input", endpoint: "embedding" },
      response: { embedding: [0.1, 0.2, 0.3] },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: JSON.stringify({ model: "text-embedding-3-small", input: "test input" }),
    });
    const data = await res.json();
    expect(data.data[0].embedding).toEqual([0.1, 0.2, 0.3]);
    await mock.stop();
  });
});

describe("text-to-speech", () => {
  test("TTS returns audio bytes with correct content-type", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "hello world", endpoint: "speech" },
      response: { audio: "AAAA", format: "mp3" },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "tts-1", input: "hello world", voice: "alloy" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    const buffer = await res.arrayBuffer();
    expect(buffer.byteLength).toBeGreaterThan(0);
    await mock.stop();
  });

  test("TTS respects format for content-type", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "test", endpoint: "speech" },
      response: { audio: "AAAA", format: "opus" },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "tts-1", input: "test", voice: "alloy" }),
    });
    expect(res.headers.get("content-type")).toBe("audio/opus");
    await mock.stop();
  });

  test("TTS defaults to mp3 when no format specified", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { userMessage: "default", endpoint: "speech" },
      response: { audio: "AAAA" },
    });
    await mock.start();

    const res = await fetch(`${mock.url}/v1/audio/speech`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test" },
      body: JSON.stringify({ model: "tts-1", input: "default", voice: "alloy" }),
    });
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    await mock.stop();
  });
});

describe("transcription plain-text formats", () => {
  async function transcribe(
    mock: LLMock,
    responseFormat: string,
    endpoint: "transcriptions" | "translations" = "transcriptions",
  ): Promise<Response> {
    const formData = new FormData();
    formData.append("file", new Blob(["fake audio"]), "test.wav");
    formData.append("model", "whisper-1");
    formData.append("response_format", responseFormat);
    return fetch(`${mock.url}/v1/audio/${endpoint}`, { method: "POST", body: formData });
  }

  test("text, srt and vtt are returned as plain text, not JSON", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: {
        transcription: {
          text: "Hello there. General Kenobi.",
          segments: [
            { id: 0, text: " Hello there.", start: 0, end: 1.5 },
            { id: 1, text: " General Kenobi.", start: 1.5, end: 3661.25 },
          ],
        },
      },
    });
    await mock.start();

    const text = await transcribe(mock, "text");
    expect(text.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await text.text()).toBe("Hello there. General Kenobi.");

    const srt = await transcribe(mock, "srt");
    expect(srt.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await srt.text()).toBe(
      "1\n00:00:00,000 --> 00:00:01,500\nHello there.\n\n" +
        "2\n00:00:01,500 --> 01:01:01,250\nGeneral Kenobi.\n",
    );

    const vtt = await transcribe(mock, "vtt");
    expect(await vtt.text()).toBe(
      "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello there.\n\n" +
        "00:00:01.500 --> 01:01:01.250\nGeneral Kenobi.\n",
    );
    await mock.stop();
  });
  test("translations answer text, srt and vtt as plain text too", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "translation" },
      response: { transcription: { text: "Hello there.", duration: 2 } },
    });
    await mock.start();

    const text = await transcribe(mock, "text", "translations");
    expect(text.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await text.text()).toBe("Hello there.");

    // No segments: one cue spans the whole text, from 0 to `duration`.
    const srt = await transcribe(mock, "srt", "translations");
    expect(srt.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await srt.text()).toBe("1\n00:00:00,000 --> 00:00:02,000\nHello there.\n");

    const vtt = await transcribe(mock, "vtt", "translations");
    expect(vtt.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await vtt.text()).toBe("WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello there.\n");

    const json = await transcribe(mock, "json", "translations");
    expect(json.headers.get("content-type")).toBe("application/json");
    expect(await json.json()).toEqual({ text: "Hello there." });
    await mock.stop();
  });

  test("the openai SDK gets the transcript back as a string", async () => {
    const mock = new LLMock({ port: 0 });
    mock.addFixture({
      match: { endpoint: "transcription" },
      response: {
        transcription: {
          text: "Hello there.",
          segments: [{ id: 0, text: " Hello there.", start: 0, end: 1.5 }],
        },
      },
    });
    await mock.start();
    const client = new OpenAI({ baseURL: `${mock.url}/v1`, apiKey: "test", maxRetries: 0 });
    const file = () => toFile(Buffer.from("fake audio"), "test.wav");

    const text = await client.audio.transcriptions.create({
      file: await file(),
      model: "whisper-1",
      response_format: "text",
    });
    expect(text).toBe("Hello there.");

    const vtt = await client.audio.transcriptions.create({
      file: await file(),
      model: "whisper-1",
      response_format: "vtt",
    });
    expect(vtt).toBe("WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHello there.\n");

    const json = await client.audio.transcriptions.create({
      file: await file(),
      model: "whisper-1",
      response_format: "verbose_json",
    });
    expect(json.text).toBe("Hello there.");
    await mock.stop();
  });
});
