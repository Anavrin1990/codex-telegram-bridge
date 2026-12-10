import assert from "node:assert/strict";
import test from "node:test";
import TelegramBot, { startTelegramPolling, TelegramHttpError } from "../src/telegram-api";

test("a reset while reading Telegram's HTTP response retries before polling", async t => {
  const waits: number[] = [];
  let responses = 0;
  t.mock.method(globalThis, "fetch", async () => {
    if (++responses === 1) {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }));
        }
      });
      return new Response(body);
    }
    return Response.json({ ok: true, result: true });
  });
  const bot = new TelegramBot("fixture");
  let polling = 0;
  t.mock.method(bot, "startPolling", async () => { polling++; });
  await startTelegramPolling(bot, [], { wait: async ms => { waits.push(ms); }, log: () => {} });
  assert.deepEqual(waits, [2000]);
  assert.equal(responses, 3);
  assert.equal(polling, 1);
});

test("Telegram startup retries transient requests and still polls if commands cannot be saved", async () => {
  const calls: string[] = [];
  const waits: number[] = [];
  let attempts = 0;
  await startTelegramPolling({
    async deleteWebHook() {
      calls.push("deleteWebhook");
      if (++attempts < 3) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    },
    async setMyCommands() { calls.push("setMyCommands"); throw new DOMException("timed out", "TimeoutError"); },
    async startPolling() { calls.push("poll"); }
  }, [], { wait: async (ms: number) => { waits.push(ms); }, log: () => {} });
  assert.deepEqual(calls, ["deleteWebhook", "deleteWebhook", "deleteWebhook", "setMyCommands", "poll"]);
  assert.deepEqual(waits, [2000, 4000]);
});

test("Telegram startup respects retry_after and does not poll until bootstrap succeeds", async () => {
  const waits: number[] = [];
  let calls = 0;
  await startTelegramPolling({
    async deleteWebHook() { if (++calls === 1) throw new TelegramHttpError("deleteWebhook", 429, 42); },
    async setMyCommands() { assert.equal(calls, 2); },
    async startPolling() { assert.equal(calls, 2); }
  }, [], { wait: async ms => { waits.push(ms); }, log: () => {} });
  assert.deepEqual(waits, [42_000]);
});

test("Telegram startup does not retry a rejected token or poll on a conflict", async () => {
  for (const status of [401, 409]) {
    let calls = 0;
    await assert.rejects(startTelegramPolling({
      async deleteWebHook() { calls++; throw new TelegramHttpError("deleteWebhook", status); },
      async setMyCommands() { assert.fail("must not publish commands"); },
      async startPolling() { assert.fail("must not start polling"); }
    }, [], { wait: async () => assert.fail("must not retry"), log: () => {} }), { status });
    assert.equal(calls, 1);
  }
});
