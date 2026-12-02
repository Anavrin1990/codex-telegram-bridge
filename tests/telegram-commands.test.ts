import assert from "node:assert/strict";
import test from "node:test";
import TelegramBot from "../src/telegram-api";
import { buildTelegramCommands } from "../src/telegram-bot";
import { t } from "../src/i18n";

test("Telegram groups cannot trigger bot commands or input handling, even for a known sender", async () => {
  const bot = new TelegramBot("test-token") as any;
  const seen: string[] = [];
  bot.on("message", () => seen.push("message"));
  bot.on("callback_query", () => seen.push("callback"));
  bot.onText(/^\/start$/, () => seen.push("start"));
  const group = { message_id: 1, chat: { id: -100, type: "supergroup" }, from: { id: 42 }, text: "/start" };
  await bot.dispatchMessage(group);
  await bot.dispatchCallbackQuery({ id: "test", from: { id: 42 }, message: group });
  assert.deepEqual(seen, []);
  await bot.dispatchMessage({ ...group, chat: { id: 42, type: "private" } });
  assert.deepEqual(seen, ["message", "start"]);
});

test("the unlink action is listed as /unlink, with localized buttons and no /panic in the public menu", () => {
  assert.equal(t("ru", "unlink"), "Отвязать");
  assert.equal(t("en", "unlink"), "Unlink");
  const commands = buildTelegramCommands();
  assert.equal(commands[0]?.command, "unlink");
  assert.ok(!commands.some(({ command }) => command === "panic"));
});

test("TelegramBot.setMyCommands sends command definitions to Telegram API", async () => {
  const calls: Array<{ method: string; payload: any }> = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop() || "";
    const payload = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, payload });

    return new Response(JSON.stringify({ ok: true, result: true }), {
      headers: { "content-type": "application/json" },
      status: 200
    });
  }) as typeof fetch;

  try {
    const bot = new TelegramBot("test-token");
    await bot.setMyCommands(buildTelegramCommands());

    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "setMyCommands");
    assert.deepEqual(calls[0].payload.commands, buildTelegramCommands());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("typing uses Telegram's transient chat action", async context => {
  const requests: unknown[] = [];
  context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push([url.split("/").pop(), JSON.parse(String(init.body))]);
    return Response.json({ ok: true, result: true });
  });
  await new TelegramBot("test-token").sendTyping(42);
  assert.deepEqual(requests, [["sendChatAction", { chat_id: 42, action: "typing" }]]);
});

test("send and edit preserve native Telegram text entities", async context => {
  const payloads: any[] = [];
  context.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    payloads.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: true });
  });
  const bot = new TelegramBot("test-token");
  const entities = [{ type: "bold" as const, offset: 0, length: 3 }];
  await bot.sendMessage(42, "abc", { entities });
  await bot.editMessageText("abcdef", { chat_id: 42, message_id: 1, entities });
  assert.deepEqual(payloads.map(data => data.entities), [entities, entities]);
});

test("buildTelegramCommands includes interrupt slash command", () => {
  const commands = buildTelegramCommands();
  assert.ok(commands.some((entry) => entry.command === "interrupt"));
});

test("buildTelegramCommands includes Codex desktop control commands", () => {
  const commands = buildTelegramCommands();
  assert.ok(commands.some((entry) => entry.command === "codex_status"));
  assert.ok(commands.some((entry) => entry.command === "codex_start"));
  assert.ok(commands.some((entry) => entry.command === "codex_stop"));
});
