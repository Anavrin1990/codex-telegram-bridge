import assert from "node:assert/strict";
import test from "node:test";
import { TelegramCodexBridge } from "../src/telegram-bot";

const chatId = 42;
type StopResult = "idle" | "stopped" | "pending" | "changed" | "unavailable";

function fixture(ipcFailure: string, outcome: StopResult = "stopped") {
  const bridge = new TelegramCodexBridge({
    allowedTelegramUserId: chatId, allowedTelegramUsername: null, botToken: "test-token",
    codexCliPath: "unused", codexHome: "fixture", codexIpcPipe: "unused-test-pipe",
    dataDir: "fixture", maxRecents: 12, pollIntervalMs: 1000, projectsPageSize: 8,
    projectsRoot: "fixture", threadsPageSize: 8, uploadsRelativeDir: "uploads",
    voiceTranscriptionEnabled: false, voiceTranscriptionFfmpegPath: "unused",
    voiceTranscriptionLanguage: "ru", voiceTranscriptionModelPath: "unused",
    voiceTranscriptionTimeoutMs: 1000, voiceTranscriptionUseGpu: false
  }) as any;
  const state = { selectedThreadId: "desktop", language: "ru" };
  const ipc: string[] = [];
  const stops: Array<{ thread: string; language: string; isCurrent: () => Promise<boolean> }> = [];
  const messages: string[] = [];
  let typingStops = 0;
  bridge.store = { getChatState: async () => ({ ...state }) };
  bridge.bot = { sendMessage: async (_: number, text: string) => { messages.push(text); } };
  bridge.typingByChatId.set(chatId, { threadId: "desktop", stop: () => { typingStops++; } });
  bridge.ipcClient = {
    interruptTurn: async (thread: string) => {
      ipc.push(thread);
      if (ipcFailure === "ENOENT" || ipcFailure === "ECONNREFUSED") {
        throw Object.assign(new Error("Cannot connect to pipe"), { code: ipcFailure });
      }
      throw new Error(ipcFailure);
    }
  };
  bridge.desktopChats = {
    requestStop: async (thread: string, language: string, isCurrent: () => Promise<boolean>) => {
      stops.push({ thread, language, isCurrent });
      return outcome;
    }
  };
  return { bridge, state, ipc, stops, messages, typingStops: () => typingStops };
}

for (const [failure, outcome] of [
  ["ENOENT", "stopped"], ["ECONNREFUSED", "idle"], ["no-client-found", "pending"],
  ["ENOENT", "unavailable"], ["no-client-found", "changed"]
] as const) {
  test(`Desktop interrupt: ${failure} uses one stop request; result ${outcome}`, async () => {
    const f = fixture(failure, outcome);
    await f.bridge.handleInterrupt(chatId);
    assert.deepEqual(f.ipc, ["desktop"]);
    assert.equal(f.stops.length, 1);
    assert.equal(f.stops[0].thread, "desktop");
    assert.equal(f.stops[0].language, "ru");
    assert.equal(f.typingStops(), outcome === "idle" || outcome === "stopped" ? 1 : 0);
    assert.equal(f.messages.length, 1);
    assert.doesNotMatch(f.messages[0], /Bot error/i);
  });
}

test("Desktop stop guard rechecks the selected thread before acting", async () => {
  const f = fixture("ENOENT");
  f.bridge.desktopChats.requestStop = async (_thread: string, _lang: string, isCurrent: () => Promise<boolean>) => {
    assert.equal(await isCurrent(), true);
    f.state.selectedThreadId = "other";
    assert.equal(await isCurrent(), false);
    return "changed";
  };
  await f.bridge.handleInterrupt(chatId);
  assert.equal(f.state.selectedThreadId, "other");
  assert.equal(f.typingStops(), 0);
});

test("Desktop interrupt does not replay an ambiguous IPC timeout", async () => {
  const f = fixture("IPC request timed out for thread-follower-interrupt-turn.");
  try {
    await f.bridge.handleInterrupt(chatId);
    assert.ok(f.messages.length, "report the timeout if handled locally");
  } catch (error) {
    assert.match(String(error), /timed out/);
  }
  assert.deepEqual(f.ipc, ["desktop"]);
  assert.equal(f.stops.length, 0);
  assert.equal(f.typingStops(), 0);
});

test("Double click cannot submit a second interrupt while Desktop stop is in flight", async () => {
  const f = fixture("ENOENT");
  const requestStop = f.bridge.desktopChats.requestStop;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.bridge.desktopChats.requestStop = async (...args: unknown[]) => {
    const outcome = await requestStop(...args);
    await blocked;
    return outcome;
  };
  const first = f.bridge.handleInterrupt(chatId);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.stops.length, 1);
  const second = f.bridge.handleInterrupt(chatId);
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second]);
  assert.deepEqual(f.ipc, ["desktop"]);
  assert.equal(f.stops.length, 1);
  await f.bridge.handleInterrupt(chatId);
  assert.equal(f.stops.length, 2, "a completed request must release the guard");
});

test("Interrupt targets an active CLI run without contacting Desktop", async () => {
  const f = fixture("ENOENT");
  let interrupts = 0;
  f.bridge.activeCliRunsByChatId.set(chatId, { run: { interrupt: () => { interrupts++; } } });
  await f.bridge.handleInterrupt(chatId);
  assert.equal(interrupts, 1);
  assert.equal(f.typingStops(), 1);
  assert.deepEqual(f.ipc, []);
  assert.equal(f.stops.length, 0);
});

test("a concurrent final reply does not suppress stop confirmation or clear a newer input", async () => {
  for (const replaced of [false, true]) {
    const f = fixture("ENOENT");
    f.bridge.replyInputByChatId.set(chatId, {});
    f.bridge.desktopChats.requestStop = async () => {
      if (replaced) f.bridge.replyInputByChatId.set(chatId, {});
      else f.bridge.replyInputByChatId.delete(chatId);
      return "stopped";
    };
    await f.bridge.handleInterrupt(chatId);
    assert.equal(f.messages.length, replaced ? 0 : 1);
    assert.equal(f.bridge.replyInputByChatId.has(chatId), replaced);
  }
});
