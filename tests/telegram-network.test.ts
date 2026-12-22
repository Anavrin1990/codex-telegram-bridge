import assert from "node:assert/strict";
import test from "node:test";
import TelegramBot, { downloadTelegramFile } from "../src/telegram-api";
import { TelegramCodexBridge } from "../src/telegram-bot";

test("voice retries getFile and a broken audio stream, then transcribes and forwards exactly once", async t => {
  const signals = new Set<AbortSignal>();
  let lookups = 0, downloads = 0, transcriptions = 0, deliveries = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.ok(init.signal);
    signals.add(init.signal);
    if (url.endsWith("/getFile")) {
      if (++lookups === 1) throw new TypeError("fetch failed");
      return Response.json({ ok: true, result: { file_path: "voice/sample.ogg" } });
    }
    assert.ok(url.endsWith("/voice/sample.ogg"));
    if (++downloads === 1) return new Response(new ReadableStream({
      start(controller) {
        controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
      }
    }));
    return new Response("complete recording");
  });
  const bridge = Object.assign(Object.create(TelegramCodexBridge.prototype), {
    bot: new TelegramBot("fixture"),
    config: { allowedTelegramUserId: 42, botToken: "fixture", voiceTranscriptionEnabled: true },
    store: { getChatState: async () => ({ selectedThreadId: "thread" }) },
    sessions: { getThread: async () => ({ id: "thread", cwd: process.cwd() }) },
    voiceTranscriber: { transcribe: async (audio: Buffer) => {
      assert.equal(audio.toString(), "complete recording");
      transcriptions++;
      return { text: "sample" };
    } },
    dispatchPromptToThread: async () => { deliveries++; }
  });
  await bridge.handleAttachmentMessage({
    message_id: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, voice: { file_id: "sample" }
  });
  assert.deepEqual([lookups, downloads, signals.size, transcriptions, deliveries], [2, 2, 4, 1, 1]);
});

test("attachment read retries timeout and HTTP 503 but stops after three attempts", async t => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) throw new DOMException("timeout", "TimeoutError");
    return new Response(null, { status: 503 });
  });
  await assert.rejects(downloadTelegramFile("https://example.invalid/voice"), { status: 503 });
  assert.equal(attempts, 3);
});

test("file reads do not repeat permanent errors or ignore a long rate limit", async t => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++attempts === 1) return new Response(null, { status: 404 });
    return Response.json({ parameters: { retry_after: 300 } }, { status: 429 });
  });
  await assert.rejects(downloadTelegramFile("https://example.invalid/doc"), { status: 404 });
  await assert.rejects(new TelegramBot("fixture").getFileLink("invalid"), { status: 429, retryAfterSeconds: 300 });
  assert.equal(attempts, 2);
});

test("an ambiguous sendMessage failure never replays the outgoing message", async t => {
  let sends = 0;
  t.mock.method(globalThis, "fetch", async () => {
    sends++;
    throw new TypeError("fetch failed");
  });
  await assert.rejects(new TelegramBot("fixture").sendMessage(42, "sample"), /fetch failed/);
  assert.equal(sends, 1);
});

test("a delayed recording cannot follow a chat switch, unlink or replacement new-chat action", async () => {
  for (const changed of [
    { selectedThreadId: "other" },
    { selectedThreadId: null, selectedProjectPath: null },
    { selectedProjectPath: "other-project" },
    { pendingAction: { type: "new-chat", createdAt: "later" } }
  ]) {
    const state = { selectedThreadId: "original", selectedProjectPath: "project", language: "ru",
      pendingAction: "pendingAction" in changed ? { type: "new-chat", createdAt: "first" } : null };
    let notices = 0;
    const bridge = Object.assign(Object.create(TelegramCodexBridge.prototype), {
      config: { allowedTelegramUserId: 42, botToken: "fixture" },
      store: { getChatState: async () => structuredClone(state) },
      sessions: { getThread: async () => ({ id: "original", cwd: "project" }) },
      transcribeTelegramVoice: async () => { Object.assign(state, changed); return "sample"; },
      bot: { sendMessage: async () => { notices++; } },
      dispatchPromptToThread: () => assert.fail("stale delivery"),
      startNewChat: () => assert.fail("stale chat creation")
    });
    await bridge.handleAttachmentMessage({
      message_id: 1, from: { id: 42 }, chat: { id: 42, type: "private" }, voice: { file_id: "sample" }
    });
    assert.equal(notices, 1);
  }
});
