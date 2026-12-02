import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CodexSessionStore } from "../src/codex-sessions";
import test from "node:test";
import { loadConfig } from "../src/config";
import { AppConfig } from "../src/config";
import { TelegramCodexBridge } from "../src/telegram-bot";
import { AssistantMessage } from "../src/types";
import { User } from "../src/telegram-api";
import { TelegramBotStore } from "../src/bot-store";

const ENV_KEYS = [
  "ALLOWED_TELEGRAM_USER_ID",
  "ALLOWED_TELEGRAM_USER_ID_FILE",
  "ALLOWED_TELEGRAM_USERNAME",
  "ALLOWED_TELEGRAM_USERNAME_FILE",
  "BOT_TOKEN",
  "BOT_TOKEN_FILE",
  "BRIDGE_INSTALLED_RUNTIME",
  "CODEX_CLI_PATH",
  "CODEX_HOME",
  "DATA_DIR",
  "MAX_RECENTS",
  "POLL_INTERVAL_MS",
  "PROJECTS_PAGE_SIZE",
  "PROJECTS_ROOT",
  "THREADS_PAGE_SIZE",
  "UPLOADS_RELATIVE_DIR",
  "VOICE_TRANSCRIPTION_ENABLED",
  "VOICE_TRANSCRIPTION_FFMPEG_PATH",
  "VOICE_TRANSCRIPTION_LANGUAGE",
  "VOICE_TRANSCRIPTION_MODEL_PATH",
  "VOICE_TRANSCRIPTION_PYTHON_PATH",
  "VOICE_TRANSCRIPTION_CUDA_DLL_DIR",
  "VOICE_TRANSCRIPTION_TIMEOUT_MS",
  "VOICE_TRANSCRIPTION_USE_GPU"
] as const;

test("Telegram attachments never follow a project junction to files outside the selected project", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-attachment-boundary-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, "project");
  const outside = path.join(dir, "outside");
  await fs.mkdir(project);
  await fs.mkdir(outside);
  const goodFile = path.join(project, "good.txt");
  await fs.writeFile(goodFile, "expected");
  await fs.writeFile(path.join(outside, "unrelated.txt"), "not for Telegram");
  await fs.symlink(outside, path.join(project, "local-link"), process.platform === "win32" ? "junction" : "dir");
  const bridge = new TelegramCodexBridge(createConfig({})) as any;
  const result = await bridge.resolveOutgoingAttachments([
    `telegram-file: ${path.join(project, "local-link", "unrelated.txt")}`,
    `telegram-file: ${goodFile}`
  ].join("\n"), project);
  assert.deepEqual(result.map((file: any) => file.filePath.toLowerCase()), [(await fs.realpath(goodFile)).toLowerCase()]);
  const uploader = new TelegramCodexBridge(createConfig({ uploadsRelativeDir: path.join("local-link", "outside-writes") })) as any;
  let fetched = false;
  uploader.downloadTelegramFile = async () => { fetched = true; return Buffer.from("must stay in project"); };
  await assert.rejects(uploader.saveTelegramAttachment({ document: { file_id: "test", file_name: "upload.txt" } }, project), /outside the project/);
  assert.equal(fetched, false);
  assert.equal(await fs.stat(path.join(outside, "outside-writes")).then(() => true, () => false), false);
});

test("installed bridge needs no voice dependencies until enabled in app-local settings", async context => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-settings-"));
  context.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await withEnv({ BRIDGE_INSTALLED_RUNTIME: "1", DATA_DIR: dataDir, BOT_TOKEN: "test-token", ALLOWED_TELEGRAM_USER_ID: "42" }, async () => {
    assert.equal(loadConfig().voiceTranscriptionEnabled, false);
    const modelPath = path.resolve(dataDir, "model");
    const pythonPath = path.resolve(dataDir, "python.exe");
    await fs.writeFile(path.join(dataDir, "voice-settings.json"), JSON.stringify({ enabled: true, device: "cpu", modelPath, pythonPath }));
    const config = loadConfig();
    assert.equal(config.voiceTranscriptionEnabled, true);
    assert.equal(config.voiceTranscriptionUseGpu, false);
    assert.equal(config.voiceTranscriptionModelPath, modelPath);
    assert.equal(config.voiceTranscriptionPythonPath, pythonPath);
  });
});

test("the installed bridge requires a numeric Telegram owner, not a reusable username", async () => {
  await withEnv({ BRIDGE_INSTALLED_RUNTIME: "1", BOT_TOKEN: "test-token", ALLOWED_TELEGRAM_USERNAME: "old_owner" }, () => {
    assert.throws(() => loadConfig(), /numeric Telegram/i);
  });
});

test("the bridge never restores Telegram group subscriptions from an older store", async context => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-private-state-"));
  context.after(() => fs.rm(dataDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dataDir, "telegram-state.json"), JSON.stringify({
    version: 1,
    chatStates: { "-100": { selectedThreadId: "other" }, "42": { selectedThreadId: "private" } }
  }));
  assert.deepEqual(await new TelegramBotStore(dataDir, 12).listChatIds(), [42]);
});

test("username-only source startup never restores stale Telegram chat subscriptions", async () => {
  const bridge = new TelegramCodexBridge(createConfig({ allowedTelegramUsername: "legacy_owner" })) as any;
  bridge.store = {
    listChatIds: async () => [42],
    getChatState: async () => { throw new Error("Do not use older unverified chat IDs."); }
  };
  await bridge.restoreTailers();
});

test("loadConfig reads BOT_TOKEN from BOT_TOKEN_FILE", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-config-"));
  const tokenPath = path.join(tempDir, "telegram-bot-token.txt");
  await fs.writeFile(tokenPath, "secret-token-from-file\n", "utf8");

  await withEnv(
    {
      ALLOWED_TELEGRAM_USERNAME: "trusted_user",
      BOT_TOKEN: "",
      BOT_TOKEN_FILE: tokenPath,
      DATA_DIR: tempDir,
      PROJECTS_ROOT: tempDir
    },
    () => {
      const config = loadConfig();
      assert.equal(config.botToken, "secret-token-from-file");
    }
  );
});

test("loadConfig reads Telegram allowlist values from secret files", async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-allowlist-"));
  const tokenPath = path.join(tempDir, "token.txt");
  const usernamePath = path.join(tempDir, "username.txt");
  const userIdPath = path.join(tempDir, "user-id.txt");

  await fs.writeFile(tokenPath, "token-from-file\n", "utf8");
  await fs.writeFile(usernamePath, "@trusted_user\n", "utf8");
  await fs.writeFile(userIdPath, "424242\n", "utf8");

  await withEnv(
    {
      ALLOWED_TELEGRAM_USERNAME: "",
      ALLOWED_TELEGRAM_USERNAME_FILE: usernamePath,
      ALLOWED_TELEGRAM_USER_ID: "",
      ALLOWED_TELEGRAM_USER_ID_FILE: userIdPath,
      BOT_TOKEN: "",
      BOT_TOKEN_FILE: tokenPath,
      DATA_DIR: tempDir,
      PROJECTS_ROOT: tempDir
    },
    () => {
      const config = loadConfig();
      assert.equal(config.allowedTelegramUsername, "trusted_user");
      assert.equal(config.allowedTelegramUserId, 424242);
      assert.equal(config.botToken, "token-from-file");
    }
  );
});

test("bridge requires both Telegram username and user id when both are configured", () => {
  const bridge = new TelegramCodexBridge(createConfig({
    allowedTelegramUserId: 42,
    allowedTelegramUsername: "trusted_user"
  }));
  const isAuthorized = (bridge as any).isAuthorized.bind(bridge) as (from?: User) => boolean;

  assert.equal(isAuthorized({ id: 42, username: "trusted_user" }), true);
  assert.equal(isAuthorized({ id: 42, username: "attacker" }), false);
  assert.equal(isAuthorized({ id: 777, username: "trusted_user" }), false);
});

test("an image in an owned desktop chat goes through IPC, not a conflicting CLI writer", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const calls: unknown[][] = [];
  let cliRuns = 0;
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project" }) };
  (bridge as any).ipcClient = { sendUserMessage: async (...args: unknown[]) => {
    calls.push(args);
    return { resultType: "success" };
  } };
  (bridge as any).bot = { sendMessage: async () => ({}) };
  (bridge as any).startCliResume = async () => { cliRuns += 1; };
  await (bridge as any).dispatchPromptToThread(42, {
    id: "owned-thread", cwd: "D:\\Test project", title: "Test", transportKind: "ipc"
  }, "Look at this", ["photo.png"]);
  assert.equal(cliRuns, 0);
  assert.deepEqual(calls, [["owned-thread", "D:\\Test project", "Look at this", ["photo.png"]]]);
});

test("new Telegram chats are created in Desktop only, including attachments", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const calls: unknown[] = [];
  let cliCalls = 0;
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project", selectedThreadId: "caller", language: "ru" }) };
  (bridge as any).desktopChats = { createChat: async (options: unknown) => { calls.push(options); return "desktop-new"; } };
  (bridge as any).cliBridge = { createSession: () => { cliCalls++; return { threadStarted: Promise.resolve("old-cli"), completed: Promise.resolve({}) }; } };
  (bridge as any).sessions = { refresh: async () => {} };
  (bridge as any).waitForThread = async () => ({ id: "desktop-new", transportKind: "ipc" });
  (bridge as any).selectThread = async (...args: unknown[]) => { calls.push(args); };
  (bridge as any).watchCliRun = async () => {};
  (bridge as any).bot = { sendMessage: async () => ({}) };
  await (bridge as any).startNewChat(42, "Hello", ["photo.png"]);
  assert.equal(cliCalls, 0);
  assert.deepEqual(calls, [
    { cwd: "D:\\Test project", callerThreadId: "caller", prompt: "Hello", images: ["photo.png"], profileId: undefined },
    [42, "desktop-new"]
  ]);
});

test("Desktop creation failure never creates a CLI session and leaves the selection intact", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  let cliCalls = 0;
  let selections = 0;
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project", selectedThreadId: "caller", language: "ru" }) };
  (bridge as any).desktopChats = { createChat: async () => { throw new Error("Desktop unavailable"); } };
  (bridge as any).cliBridge = { createSession: () => { cliCalls++; throw new Error("CLI must not run"); } };
  (bridge as any).selectThread = async () => { selections++; };
  (bridge as any).bot = { sendMessage: async () => ({}) };
  await assert.rejects((bridge as any).startNewChat(42, "Hello", []), /Desktop unavailable/);
  assert.equal(cliCalls, 0);
  assert.equal(selections, 0);
});

test("overlapping new-chat requests create only one Desktop chat", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  let creates = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project", selectedThreadId: "caller" }) };
  (bridge as any).desktopChats = { createChat: async () => { creates++; await gate; return "new"; } };
  (bridge as any).sessions = { refresh: async () => {} };
  (bridge as any).waitForThread = async () => ({ id: "new" });
  (bridge as any).selectThread = async () => {};
  (bridge as any).bot = { sendMessage: async () => ({}) };
  const first = (bridge as any).startNewChat(42, "first", []);
  const second = (bridge as any).startNewChat(42, "second", []);
  await Promise.resolve(); await Promise.resolve();
  release();
  await Promise.all([first, second]);
  assert.equal(creates, 1);
});

test("plain text defaults to Desktop, while explicit CLI new-chat mode selects CLI", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  let pending: any = null;
  const routes: string[] = [];
  (bridge as any).isAuthorized = () => true;
  (bridge as any).store = {
    getChatState: async () => ({ selectedProjectPath: "D:\\Test project", selectedThreadId: null, pendingAction: pending }),
    setPendingAction: async () => { pending = null; }
  };
  (bridge as any).startNewChat = async () => { routes.push("desktop"); };
  (bridge as any).startNewCliChat = async () => { routes.push("cli"); };
  await (bridge as any).handlePlainText(42, { id: 42 }, "Default");
  pending = { type: "new-chat-cli" };
  await (bridge as any).handlePlainText(42, { id: 42 }, "Explicit CLI");
  assert.deepEqual(routes, ["desktop", "cli"]);
});

test("menus expose distinct Desktop and CLI buttons and preserve the selected creation mode", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const pending: string[] = [];
  let menu: any;
  const state = { selectedProjectPath: "D:\\Test project", selectedThreadId: null, language: "ru", notificationMode: "all", profileId: "default", pinnedProjectPaths: [], favoriteThreadIds: [] };
  (bridge as any).store = {
    getChatState: async () => state,
    setPendingAction: async (_id: number, type: string) => { pending.push(type); }
  };
  (bridge as any).sendOrEditMessage = async (_id: number, _text: string, options: any) => { menu = options; };
  await (bridge as any).renderMainMenu(42);
  const buttons = menu.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.find((button: any) => button.callback_data === "newchat").text, "Новый чат в Codex");
  assert.equal(buttons.find((button: any) => button.callback_data === "newchat-cli").text, "Новый чат CLI");
  await (bridge as any).prepareNewChat(42);
  await (bridge as any).prepareNewChat(42, undefined, "cli");
  assert.deepEqual(pending, ["new-chat", "new-chat-cli"]);
});

test("buttons from before a restart can reopen a selected project or select another one", async () => {
  const config = createConfig({ allowedTelegramUserId: 42, allowedTelegramUsername: null });
  const oldBridge = new TelegramCodexBridge(config) as any;
  const restarted = new TelegramCodexBridge(config) as any;
  const selected = "D:\\Selected";
  const another = "D:\\Another";
  const opened: string[] = [];
  const errors: string[] = [];
  let projectReads = 0;
  const state = { selectedProjectPath: selected, selectedThreadId: null, language: "ru", favoriteThreadIds: [] };
  restarted.store = {
    getChatState: async () => state,
    setSelectedProject: async (_id: number, project: string) => { state.selectedProjectPath = project; }
  };
  restarted.sessions = {
    listProjects: async () => { projectReads++; return [{ path: another }]; },
    getThreadsForProject: async (project: string) => { opened.push(project); return []; }
  };
  restarted.bot = {
    answerCallbackQuery: async () => {},
    editMessageText: async () => {},
    sendMessage: async (_id: number, text: string) => { errors.push(text); }
  };
  await restarted.handleCallbackQuery({
    id: "chats", from: { id: 42 }, message: { chat: { id: 42 }, message_id: 1 },
    data: "threads:" + oldBridge.getProjectKey(selected) + ":0"
  });
  await restarted.handleCallbackQuery({
    id: "project", from: { id: 42 }, message: { chat: { id: 42 }, message_id: 2 },
    data: "project:" + oldBridge.getProjectKey(another)
  });
  assert.deepEqual(opened, [selected, another]);
  assert.equal(state.selectedProjectPath, another);
  assert.equal(projectReads, 1);
  assert.deepEqual(errors, []);
});

test("projects button acknowledges early and still renders when Telegram rejects an expired callback", async () => {
  const bridge = new TelegramCodexBridge(createConfig({ allowedTelegramUserId: 42, allowedTelegramUsername: null })) as any;
  const calls: string[] = [];
  bridge.bot = {
    answerCallbackQuery: async () => { calls.push("ack"); throw new Error("query is too old"); }
  };
  bridge.renderProjects = async () => { calls.push("projects"); };
  await bridge.handleCallbackQuery({
    id: "expired", from: { id: 42 }, message: { chat: { id: 42 }, message_id: 1 }, data: "projects:0"
  });
  assert.deepEqual(calls, ["ack", "projects"]);
});

test("explicit CLI creation uses only CLI and retains run tracking", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  let cliCalls = 0;
  let selected: string | null = null;
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project", profileId: "default" }) };
  (bridge as any).desktopChats = { createChat: async () => { throw new Error("Desktop must not run"); } };
  (bridge as any).cliBridge = { createSession: () => { cliCalls++; return { threadStarted: Promise.resolve("explicit-cli"), completed: Promise.resolve({}) }; } };
  (bridge as any).sessions = { refresh: async () => {} };
  (bridge as any).waitForThread = async () => ({ id: "explicit-cli" });
  (bridge as any).selectThread = async (_id: number, id: string) => { selected = id; };
  (bridge as any).watchCliRun = async () => {};
  await (bridge as any).startNewCliChat(42, "Hello", []);
  assert.equal(cliCalls, 1);
  assert.equal(selected, "explicit-cli");
  assert.equal((bridge as any).activeCliRunsByChatId.get(42).threadId, "explicit-cli");
});

test("successful desktop delivery is silent, but IPC errors are still reported", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const messages: string[] = [];
  let response: any = { resultType: "success" };
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project" }) };
  (bridge as any).ipcClient = { sendUserMessage: async () => response };
  (bridge as any).bot = { sendMessage: async (_chatId: number, text: string) => { messages.push(text); } };
  const thread = { id: "owned-thread", cwd: "D:\\Test project", title: "Test", transportKind: "ipc" };
  await (bridge as any).dispatchPromptToThread(42, thread, "Hello", []);
  assert.deepEqual(messages, []);
  response = { resultType: "error", error: "test-delivery-failure" };
  await (bridge as any).dispatchPromptToThread(42, thread, "Hello", []);
  assert.deepEqual(messages, ["Codex IPC error: test-delivery-failure"]);
});

test("CLI resume also omits the per-message sent acknowledgement", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const messages: string[] = [];
  (bridge as any).store = { getChatState: async () => ({ profileId: "default" }) };
  (bridge as any).cliBridge = { resumeSession: () => ({ completed: Promise.resolve({}) }) };
  (bridge as any).startTailer = async () => {};
  (bridge as any).watchCliRun = async () => {};
  (bridge as any).bot = { sendMessage: async (_chatId: number, text: string) => { messages.push(text); } };
  await (bridge as any).startCliResume(42, { id: "cli-thread", cwd: "D:\\Test project", title: "Test" }, "Hello", []);
  assert.deepEqual(messages, []);
  assert.equal((bridge as any).activeCliRunsByChatId.get(42).threadId, "cli-thread");
});

test("no-client-found cannot launch a CLI writer when desktop discovery still finds the owner", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const messages: string[] = [];
  let cliRuns = 0;
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project" }) };
  (bridge as any).ipcClient = {
    sendUserMessage: async () => ({ resultType: "error", error: "no-client-found" }),
    discoverThreadOwner: async () => "desktop-owner"
  };
  (bridge as any).bot = { sendMessage: async (_chatId: number, text: string) => { messages.push(text); } };
  (bridge as any).startCliResume = async () => { cliRuns += 1; };
  await (bridge as any).dispatchPromptToThread(42, {
    id: "owned-thread", cwd: "D:\\Test project", title: "Test", transportKind: "ipc"
  }, "Hello", []);
  assert.equal(cliRuns, 0);
  assert.ok(messages.some((text) => text.includes("IPC")));
});

test("an unowned Desktop chat is forwarded through the current app tools", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  let cliRuns = 0;
  const sent: unknown[][] = [];
  (bridge as any).desktopChats = { sendMessage: async (...args: unknown[]) => { sent.push(args); } };
  (bridge as any).store = { getChatState: async () => ({ selectedProjectPath: "D:\\Test project" }) };
  (bridge as any).ipcClient = {
    sendUserMessage: async () => ({ resultType: "error", error: "no-client-found" }),
    discoverThreadOwner: async () => null
  };
  (bridge as any).bot = { sendMessage: async () => ({}) };
  (bridge as any).startCliResume = async () => { cliRuns += 1; };
  await (bridge as any).dispatchPromptToThread(42, {
    id: "unowned-thread", cwd: "D:\\Test project", title: "Test", transportKind: "ipc"
  }, "Hello", []);
  assert.equal(cliRuns, 0);
  assert.deepEqual(sent, [["unowned-thread", "Hello", []]]);
});

test("a missing legacy pipe sends through Desktop; an uncertain write is never retried", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const sent: unknown[][] = [];
  let error = Object.assign(new Error("missing"), { code: "ENOENT" });
  (bridge as any).store = { getChatState: async () => ({}) };
  (bridge as any).ipcClient = { sendUserMessage: async () => { throw error; } };
  (bridge as any).desktopChats = { sendMessage: async (...args: unknown[]) => { sent.push(args); } };
  (bridge as any).startCliResume = async () => assert.fail("Desktop chat must stay in Desktop");
  const thread = { id: "desktop-thread", cwd: "D:\\Test", transportKind: "ipc" };
  await (bridge as any).dispatchPromptToThread(42, thread, "Hello", ["photo.png"]);
  assert.deepEqual(sent, [["desktop-thread", "Hello", ["photo.png"]]]);
  error = Object.assign(new Error("connection closed after write"), { code: "ECONNRESET" });
  await assert.rejects((bridge as any).dispatchPromptToThread(42, thread, "Second", []), /after write/);
  assert.equal(sent.length, 1);
});

test("typing refreshes while a Desktop turn runs, then stops on the session completion event", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "typing-test-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessionFilePath = path.join(dir, "session.jsonl");
  await fs.writeFile(sessionFilePath, "");
  context.mock.timers.enable({ apis: ["setInterval"] });
  const bridge = new TelegramCodexBridge(createConfig({ pollIntervalMs: 100_000 })) as any;
  bridge.store = { getChatState: async () => ({ selectedThreadId: "desktop", notificationMode: "mute" }) };
  bridge.ipcClient = { sendUserMessage: async () => ({ resultType: "success" }) };
  const typing: number[] = [];
  bridge.bot = { sendTyping: async (chatId: number) => { typing.push(chatId); } };
  const thread = { id: "desktop", cwd: dir, sessionFilePath, transportKind: "ipc" };
  await bridge.startTailer(42, thread);
  try {
    await bridge.dispatchPromptToThread(42, thread, "Test", []);
    assert.deepEqual(typing, [42]);
    context.mock.timers.tick(4_000);
    await Promise.resolve();
    assert.deepEqual(typing, [42, 42]);
    await fs.appendFile(sessionFilePath, JSON.stringify({ type: "event_msg", timestamp: new Date().toISOString(), payload: { type: "task_complete" } }) + "\n");
    await bridge.tailersByChatId.get(42).tick();
    context.mock.timers.tick(4_000);
    assert.deepEqual(typing, [42, 42]);
  } finally {
    await bridge.stopTailer(42);
  }
});

test("typing stops on final or abort even when the Desktop turn started before the latest Telegram input", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "typing-steered-turn-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessionFilePath = path.join(dir, "session.jsonl");
  await fs.writeFile(sessionFilePath, "");
  context.mock.timers.enable({ apis: ["setInterval"] });
  const bridge = new TelegramCodexBridge(createConfig({ pollIntervalMs: 100_000 })) as any;
  bridge.store = { getChatState: async () => ({ selectedThreadId: "desktop", notificationMode: "mute" }) };
  bridge.ipcClient = { sendUserMessage: async () => ({ resultType: "success" }) };
  const signals: AbortSignal[] = [];
  bridge.bot = { sendTyping: async (_id: number, signal: AbortSignal) => { signals.push(signal); } };
  const thread = { id: "desktop", cwd: dir, sessionFilePath, transportKind: "ipc" };
  await bridge.startTailer(42, thread);
  const record = async (type: string, payload: unknown, timestamp = Date.now()) => {
    await fs.appendFile(sessionFilePath, JSON.stringify({ timestamp: new Date(timestamp).toISOString(), type, payload }) + "\n");
    await bridge.tailersByChatId.get(42).tick();
  };
  try {
    for (const finish of ["final_answer", "turn_aborted"]) {
      const startedAt = Date.now() - 60_000;
      await record("event_msg", { type: "task_started", started_at: Math.floor(startedAt / 1000) }, startedAt);
      await bridge.dispatchPromptToThread(42, thread, "Продолжить текущий ход", []);
      const signal = signals.at(-1)!;
      assert.equal(signal.aborted, false);
      if (finish === "final_answer") {
        await record("response_item", {
          type: "message", role: "assistant", phase: finish, content: [{ type: "output_text", text: "Готово" }]
        });
      } else {
        await record("event_msg", { type: finish, started_at: Math.floor(startedAt / 1000) });
      }
      assert.equal(signal.aborted, true, finish);
      const count = signals.length;
      context.mock.timers.tick(4000);
      assert.equal(signals.length, count);
    }
  } finally {
    bridge.typingByChatId.get(42)?.stop();
    await bridge.stopTailer(42);
  }
});

test("typing stops when CLI finishes or Desktop delivery fails", async context => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const bridge = new TelegramCodexBridge(createConfig({})) as any;
  bridge.store = { getChatState: async () => ({}) };
  bridge.sessions = { refresh: async () => {} };
  bridge.startTailer = async () => {};
  const typing: number[] = [];
  bridge.bot = { sendTyping: async (chatId: number) => { typing.push(chatId); } };
  let finish!: (value: unknown) => void;
  const completed = new Promise(resolve => { finish = resolve; });
  bridge.cliBridge = { resumeSession: () => ({ completed }) };
  const thread = { id: "test", cwd: "D:\\Test" };
  await bridge.startCliResume(42, thread, "Test CLI", []);
  finish({ exitCode: 0 });
  await new Promise<void>(resolve => setImmediate(resolve));
  context.mock.timers.tick(4_000);
  assert.deepEqual(typing, [42]);
  bridge.ipcClient = { sendUserMessage: async () => { throw new Error("delivery failed"); } };
  await assert.rejects(bridge.dispatchPromptToThread(42, { ...thread, transportKind: "ipc" }, "Test Desktop", []), /delivery failed/);
  context.mock.timers.tick(4_000);
  assert.deepEqual(typing, [42, 42]);
});

test("/unlink and legacy /panic detach the chat while /interrupt only interrupts the current turn", async () => {
  const bridge = new TelegramCodexBridge(createConfig({ allowedTelegramUserId: 42 })) as any;
  let selectedThreadId: string | null = "desktop";
  const stopped: number[] = [];
  const interrupted: string[] = [];
  bridge.store = {
    init: async () => {},
    getChatState: async () => ({ selectedThreadId, language: "ru" }),
    clearSelection: async () => { selectedThreadId = null; return { selectedThreadId, language: "ru" }; }
  };
  bridge.ipcClient = {
    connect: async () => {},
    interruptTurn: async (id: string) => { interrupted.push(id); }
  };
  bridge.restoreTailers = async () => {};
  bridge.stopTailer = async (chatId: number) => { stopped.push(chatId); };
  bridge.renderMainMenu = async () => {};
  bridge.bot.deleteWebHook = async () => true;
  bridge.bot.setMyCommands = async () => true;
  bridge.bot.startPolling = async () => {};
  bridge.bot.sendMessage = async () => {};
  await bridge.start();

  const send = async (text: string) => {
    await bridge.bot.dispatchMessage({ message_id: 1, chat: { id: 42, type: "private" }, from: { id: 42 }, text });
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  await send("/interrupt");
  assert.equal(selectedThreadId, "desktop");
  assert.deepEqual(stopped, []);
  assert.deepEqual(interrupted, ["desktop"]);
  await send("/unlink@BridgeBot");
  assert.equal(selectedThreadId, null);
  selectedThreadId = "desktop";
  await send("/panic");
  assert.equal(selectedThreadId, null);
  bridge.bot.answerCallbackQuery = async () => true;
  for (const data of ["unlink", "panic"]) {
    selectedThreadId = "desktop";
    await bridge.handleCallbackQuery({ data, id: "test", from: { id: 42 }, message: { chat: { id: 42 } } });
    assert.equal(selectedThreadId, null);
  }
  assert.deepEqual(stopped, [42, 42, 42, 42]);
  assert.deepEqual(interrupted, ["desktop"]);
});

test("Telegram model commands persist only for the selected Desktop thread, and /start puts unlink first", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-model-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = createConfig({ codexHome: dir, dataDir: dir, allowedTelegramUserId: 42 });
  const bridge = new TelegramCodexBridge(config) as any;
  const thread = { id: "thread-a", cwd: dir, transportKind: "ipc", title: "Thread A" };
  const other = { ...thread, id: "thread-b" };
  const output: { text: string; options?: any }[] = [];
  bridge.sessions = { getThread: async (id: string) => id === thread.id ? thread : other };
  bridge.ipcClient = { connect: async () => {} };
  bridge.restoreTailers = async () => {};
  bridge.startTailer = async () => {};
  bridge.bot.deleteWebHook = async () => true;
  bridge.bot.setMyCommands = async (commands: { command: string }[]) => {
    assert.ok(commands.some(x => x.command === "model"));
    assert.ok(commands.some(x => x.command === "reasoning"));
  };
  bridge.bot.startPolling = async () => {};
  bridge.bot.answerCallbackQuery = async () => true;
  bridge.bot.sendMessage = async (_: number, text: string, options?: unknown) => { output.push({ text, options }); };
  await bridge.store.setSelectedThread(42, thread.id, dir);
  await bridge.start();
  const send = async (command: string, fromId = 42) => {
    const done = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`No Telegram response to ${command}`)), 1000);
      bridge.bot.sendMessage = async (_: number, text: string, options?: unknown) => {
        output.push({ text, options }); clearTimeout(timeout); resolve();
      };
    });
    await bridge.bot.dispatchMessage({ message_id: 1, chat: { id: 42, type: "private" }, from: { id: fromId }, text: command });
    await done;
  };
  const click = async (data: string) => bridge.handleCallbackQuery({
    id: "test", from: { id: 42 }, data, message: { chat: { id: 42 } }
  });
  await send("/model");
  assert.match(output.at(-1)!.text, /список моделей.*недоступен/i);
  await fs.writeFile(path.join(dir, "models_cache.codex_work_desktop.json"), JSON.stringify({
    models: [
      { slug: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", priority: 2, visibility: "list" },
      { slug: "private-test", display_name: "Hidden model", priority: 0, visibility: "hide" },
      { slug: "gpt-6.2-sol", display_name: "GPT-6.2 Sol", priority: 1, visibility: "list" }
    ]
  }));
  await click("desktop-model");
  const choices = output.at(-1)!.options.reply_markup.inline_keyboard.flat();
  assert.deepEqual(choices.slice(0, 2).map((button: any) => button.text), ["GPT-6.2 Sol", "GPT-6.2 Astra"]);
  assert.ok(!choices.some((button: any) => /^(high|low|Hidden model)$/.test(button.text)));
  await click(choices[1].callback_data);
  assert.deepEqual((await bridge.store.getChatState(42)).desktopOverrides, { "thread-a": { model: "gpt-6.2-astra" } });
  await bridge.store.setSelectedThread(42, other.id, dir);
  await click(choices[0].callback_data);
  assert.deepEqual((await bridge.store.getChatState(42)).desktopOverrides, { "thread-a": { model: "gpt-6.2-astra" } });
  await bridge.store.setSelectedThread(42, thread.id, dir);
  await send("/model@BridgeBot gpt-6.2-sol");
  await send("/reasoning high");
  await send("/reasoning unmatched");
  const restarted = new TelegramBotStore(dir, 12);
  assert.deepEqual((await restarted.getChatState(42)).desktopOverrides, {
    "thread-a": { model: "gpt-6.2-sol", thinking: "high" }
  });
  await bridge.store.setSelectedThread(42, other.id, dir);
  await send("/reasoning");
  assert.match(output.at(-1)!.text, /^Модель: Как в Codex$/m);
  const stale: string = output.at(-1)!.options.reply_markup.inline_keyboard.flat()
    .find((button: any) => button.text.includes("high")).callback_data;
  await bridge.store.setSelectedThread(42, thread.id, dir);
  await click(stale);
  await send("/model default");
  assert.deepEqual((await bridge.store.getChatState(42)).desktopOverrides, { "thread-a": { thinking: "high" } });
  await send("/start");
  assert.equal(output.at(-1)?.options.reply_markup.inline_keyboard[0][0].callback_data, "unlink");
});

test("an overridden Desktop prompt takes the native route exactly once without CLI fallback", async () => {
  const bridge = new TelegramCodexBridge(createConfig({})) as any;
  const thread = { id: "desktop", transportKind: "ipc", cwd: "D:\\Test" };
  bridge.store = { getChatState: async () => ({ language: "ru", desktopOverrides: { desktop: { thinking: "high" } } }) };
  bridge.bot = { sendTyping: async () => {} };
  bridge.ipcClient = { sendUserMessage: async () => { throw Error("must not take legacy IPC"); } };
  bridge.cliBridge = { resumeSession: () => { throw Error("must not start CLI"); } };
  let sent = 0;
  bridge.desktopChats = { sendMessage: async (id: string, prompt: string, images: string[], turnId: string, overrides: unknown) => {
    sent++;
    assert.equal(id, thread.id); assert.equal(prompt, "Hello");
    assert.deepEqual(images, []); assert.match(turnId, /^mcp-turn-telegram-/);
    assert.deepEqual(overrides, { thinking: "high" });
    throw Error("native delivery rejected");
  } };
  await assert.rejects(bridge.dispatchPromptToThread(42, thread, "Hello", [], "Hello"), /native delivery rejected/);
  assert.equal(sent, 1);
  assert.equal(bridge.typingByChatId.has(42), false);
});

test("Telegram text replies include the source message and selected quote only from the same chat", async () => {
  const bridge = new TelegramCodexBridge(createConfig({ allowedTelegramUserId: 42 })) as any;
  const thread = { id: "desktop", cwd: "D:\\Test" };
  bridge.store = { getChatState: async () => ({ selectedThreadId: thread.id }) };
  bridge.sessions = { getThread: async () => thread };
  const sent: string[] = [];
  bridge.dispatchPromptToThread = async (_chatId: number, _thread: unknown, prompt: string) => { sent.push(prompt); };
  const chat = { id: 42, type: "private" };
  const from = { id: 42 };
  const message = {
    message_id: 8, chat, from, text: "Поясни второй пункт", quote: { text: "Второй пункт" },
    reply_to_message: { message_id: 7, chat, text: "Первый пункт\nВторой пункт" }
  };
  await bridge.handlePlainText(42, from, message.text, message);
  assert.match(sent[0], /"messageId":7/);
  assert.ok(sent[0].includes(JSON.stringify(message.reply_to_message.text)));
  assert.match(sent[0], /"quote":"Второй пункт"/);
  assert.ok(sent[0].endsWith(message.text));
  await bridge.handlePlainText(42, from, message.text, {
    ...message, reply_to_message: { ...message.reply_to_message, chat: { id: 77, type: "private" } }
  });
  assert.equal(sent[1], message.text);
});

test("replying to an older Telegram voice message transcribes it in memory as context", async () => {
  const bridge = new TelegramCodexBridge(createConfig({
    allowedTelegramUserId: 42, voiceTranscriptionEnabled: true
  })) as any;
  const thread = { id: "desktop", cwd: "D:\\Test" };
  bridge.store = { getChatState: async () => ({ selectedThreadId: thread.id }) };
  bridge.sessions = { getThread: async () => thread };
  const forwarded: string[] = [];
  bridge.dispatchPromptToThread = async (_chatId: number, _thread: unknown, prompt: string) => { forwarded.push(prompt); };
  const audio = Buffer.from("voice");
  const downloaded: string[] = [];
  bridge.downloadTelegramFile = async (fileId: string) => {
    downloaded.push(fileId);
    return audio;
  };
  bridge.voiceTranscriber = { transcribe: async (bytes: Buffer) => {
    assert.equal(bytes.toString(), "voice");
    return { text: "Старая голосовая запись." };
  } };
  const chat = { id: 42, type: "private" };
  const from = { id: 42 };
  const message = {
    chat, from, message_id: 651, text: "Что сказано?",
    reply_to_message: { chat, message_id: 650, voice: { file_id: "referenced-voice" } }
  };
  await bridge.handlePlainText(chat.id, from, message.text, message);
  assert.match(forwarded[0], /"voiceTranscript":"Старая голосовая запись."/);
  assert.ok(forwarded[0].endsWith(message.text));
  assert.deepEqual(downloaded, ["referenced-voice"]);
  assert.deepEqual(audio, Buffer.alloc(audio.length));
  bridge.downloadTelegramFile = async () => { throw new Error("old file unavailable"); };
  await bridge.handlePlainText(chat.id, from, message.text, message);
  assert.match(forwarded[1], /"voiceTranscriptStatus":"unavailable"/);
  assert.ok(forwarded[1].endsWith(message.text));
});

test("a reply reuses the exact Telegram voice transcript from Codex history after restart", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-history-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = createConfig({ allowedTelegramUserId: 42, botToken: "12345:test-token", voiceTranscriptionEnabled: true });
  const thread = { id: "desktop", cwd: dir, sessionFilePath: path.join(dir, "session.jsonl") };
  const forwarded: string[] = [];
  const makeBridge = (settings = config) => {
    const bridge = new TelegramCodexBridge(settings) as any;
    bridge.store = { getChatState: async () => ({ selectedThreadId: thread.id }) };
    const sessions = new CodexSessionStore(dir);
    bridge.sessions = sessions;
    context.mock.method(sessions, "getThread", async () => thread);
    bridge.dispatchPromptToThread = async (_chatId: number, _thread: unknown, prompt: string) => { forwarded.push(prompt); };
    return bridge;
  };
  const chat = { id: 42, type: "private" };
  const from = { id: 42 };
  const voice = { chat, from, message_id: 650, voice: { file_id: "audio" } };
  const transcript = "Первая строка.\nВторая строка 🎙️";
  const first = makeBridge();
  first.downloadTelegramFile = async () => Buffer.from("audio");
  first.voiceTranscriber = { transcribe: async () => ({ text: transcript }) };
  await first.handleAttachmentMessage({ ...voice, reply_to_message: { chat, message_id: 649, text: "Старое сообщение" } });
  assert.ok(forwarded[0].includes(transcript));
  const record = (role: "user" | "assistant", text: string) => JSON.stringify({
    type: "response_item", payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] }
  });
  const desktopRecord = JSON.stringify({
    type: "response_item", payload: {
      type: "function_call_output", namespace: "codex_app", name: "send_message_to_thread",
      output: `<codex_delegation>\n  <source_thread_id>019ee5ec-c7af-70a2-a0dd-583e23ac3555</source_thread_id>\n  <input>${forwarded[0]}</input>\n</codex_delegation>`
    }
  });
  const assistantRecord = record("assistant", forwarded[0].replace("Первая строка", "Ошибка истории"));
  const restarted = makeBridge({ ...config, voiceTranscriptionEnabled: false });
  let downloads = 0;
  restarted.downloadTelegramFile = async () => { downloads++; throw new Error("unexpected download"); };
  const reply = { chat, from, message_id: 651, text: "Что сказано?", reply_to_message: voice };
  for (const savedInput of [record("user", forwarded[0]), desktopRecord]) {
    await fs.writeFile(thread.sessionFilePath, `${savedInput}\n${assistantRecord}\n`);
    await restarted.handlePlainText(chat.id, from, reply.text, reply);
    const prompt = forwarded.at(-1)!;
    const result = JSON.parse(prompt.split("\n")[1]);
    assert.equal(result.voiceTranscript, transcript);
    assert.ok(prompt.endsWith(reply.text));
  }
  assert.equal(downloads, 0);
  const otherBot = makeBridge({ ...config, botToken: "99999:test-token", voiceTranscriptionEnabled: false });
  await otherBot.handlePlainText(chat.id, from, reply.text, reply);
  assert.equal(JSON.parse(forwarded.at(-1)!.split("\n")[1]).voiceTranscriptStatus, "unavailable");
});

test("Telegram voice is processed in memory and forwards the transcript with reply context", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-private-voice-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bridge = new TelegramCodexBridge(createConfig({
    allowedTelegramUserId: 42, voiceTranscriptionEnabled: true
  })) as any;
  const voice = Buffer.from("test voice bytes");
  context.mock.method(globalThis, "fetch", async () => new Response(voice));
  const notices: string[] = [];
  bridge.bot = {
    getFileLink: async () => "https://api.telegram.org/test-voice",
    sendMessage: async (_chatId: number, text: string) => { notices.push(text); }
  };
  bridge.store = { getChatState: async () => ({ selectedThreadId: "desktop", selectedProjectPath: dir, language: "ru" }) };
  const thread = { id: "desktop", cwd: dir };
  bridge.sessions = { getThread: async () => thread };
  const forwarded: unknown[][] = [];
  bridge.dispatchPromptToThread = async (...args: unknown[]) => { forwarded.push(args); };
  let recognizedText: string | null = "Проверка голоса";
  bridge.voiceTranscriber = { transcribe: async (audio: Buffer) => {
    assert.deepEqual(audio, voice);
    return { text: recognizedText, error: recognizedText ? null : "recognition failed" };
  } };
  const chat = { id: 42, type: "private" };
  const message = {
    message_id: 2, from: { id: 42 }, chat, voice: { file_id: "sample" },
    reply_to_message: { message_id: 1, chat, caption: "Подпись к фотографии" }
  };
  await bridge.handleAttachmentMessage(message);
  recognizedText = null;
  await bridge.handleAttachmentMessage(message);
  assert.equal(forwarded.length, 1);
  assert.match(String(forwarded[0][2]), /Подпись к фотографии/);
  assert.match(String(forwarded[0][2]), /Текущее сообщение пользователя:\nПроверка голоса/);
  assert.deepEqual(forwarded[0].slice(3), [[], "Проверка голоса"]);
  assert.deepEqual(await fs.readdir(dir), []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /распознать/);
});

test("the matching voice reply keeps its formatted quote in commentary, edits, and the final answer", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-reply-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, "");
  const bridge = new TelegramCodexBridge(createConfig({ pollIntervalMs: 100_000 })) as any;
  bridge.store = { getChatState: async () => ({ selectedThreadId: "desktop", language: "ru", notificationMode: "all" }) };
  bridge.ipcClient = { sendUserMessage: async () => { throw Object.assign(new Error("missing pipe"), { code: "ENOENT" }); } };
  let voiceTurn: string;
  bridge.desktopChats = { sendMessage: async (_id: string, _prompt: string, _images: string[], turnId: string) => { voiceTurn = turnId; } };
  const sent: string[] = [];
  const edited: string[] = [];
  const sentFormats: any[] = [];
  const editedFormats: any[] = [];
  bridge.bot = {
    sendTyping: async () => {},
    sendMessage: async (_id: number, text: string, options: any) => {
      sent.push(text); sentFormats.push(options?.entities); return { message_id: sent.length };
    },
    editMessageText: async (text: string, options: any) => { edited.push(text); editedFormats.push(options?.entities); }
  };
  const thread = { id: "desktop", cwd: dir, sessionFilePath: file, transportKind: "ipc" };
  await bridge.startTailer(42, thread);
  const event = (type: string, fields = {}) => ({ type: "event_msg", payload: { type, ...fields } });
  const start = (parent: string) => event("task_started", { turn_attribution: { parent_turn_id: parent } });
  const reply = (phase: string, text: string) => ({ type: "response_item", payload: { type: "message", role: "assistant", phase, content: [{ type: "output_text", text }] } });
  try {
    const transcript = "Голосовой вопрос 🎤 <тест>";
    await bridge.dispatchPromptToThread(42, thread, transcript, [], transcript);
    assert.match(voiceTurn!, /^mcp-turn-telegram-/);
    const records = [
      start("unrelated-turn"), reply("final_answer", "Другой ответ"), event("task_complete"),
      start("other-turn"), reply("commentary", "Старый ход"), event("turn_aborted"),
      start(voiceTurn!), reply("commentary", "Новый ход"), reply("commentary", "Продолжение"),
      reply("final_answer", "Голосовой ответ"), event("task_complete")
    ];
    await fs.appendFile(file, records.map(record => JSON.stringify({ timestamp: new Date().toISOString(), ...record })).join("\n") + "\n");
    await bridge.tailersByChatId.get(42).tick();
    assert.equal(sent[0], "Другой ответ");
    assert.match(sent[2], /Новый ход/);
    assert.doesNotMatch(edited[0], /Старый ход/);
    const label = "Вы сказали:";
    const prefix = label + " " + transcript + "\n\n";
    const entities = [
      { type: "bold", offset: 0, length: label.length },
      { type: "italic", offset: label.length + 1, length: transcript.length }
    ];
    assert.ok(sent[2].startsWith(prefix));
    assert.ok(edited[0].startsWith(prefix));
    assert.equal(edited[0].split(label).length, 2);
    assert.equal(sent[3], prefix + "Голосовой ответ");
    assert.deepEqual([sentFormats[2], editedFormats[0], sentFormats[3]], [entities, entities, entities]);
    assert.equal(sentFormats[0], undefined);
    assert.equal(edited.length, 1);
  } finally {
    await bridge.stopTailer(42);
  }
});

test("each accepted Telegram input starts a fresh progress message inside the same active Codex turn", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-active-turn-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "session.jsonl");
  await fs.writeFile(file, "");
  const bridge = new TelegramCodexBridge(createConfig({ pollIntervalMs: 100_000 })) as any;
  bridge.store = { getChatState: async () => ({ selectedThreadId: "desktop", language: "ru", notificationMode: "all" }) };
  bridge.ipcClient = { sendUserMessage: async () => { throw Object.assign(new Error("missing pipe"), { code: "ENOENT" }); } };
  let finishVoiceSend!: () => void;
  let beginVoiceSend!: () => void;
  const voiceStarted = new Promise<void>(resolve => { beginVoiceSend = resolve; });
  const voiceAccepted = new Promise<void>(resolve => { finishVoiceSend = resolve; });
  bridge.desktopChats = { sendMessage: async (_threadId: string, prompt: string) => {
    if (prompt === "Новое голосовое") {
      beginVoiceSend();
      await voiceAccepted;
    }
  } };
  const sent: string[] = [];
  const edits: Array<[number, string]> = [];
  bridge.bot = {
    sendTyping: async () => {},
    sendMessage: async (_id: number, text: string) => { sent.push(text); return { message_id: sent.length }; },
    editMessageText: async (text: string, options: { message_id: number }) => { edits.push([options.message_id, text]); }
  };
  const thread = { id: "desktop", cwd: dir, sessionFilePath: file, transportKind: "ipc" };
  await bridge.startTailer(42, thread);
  const record = async (type: string, payload: unknown) => {
    await fs.appendFile(file, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n");
    await bridge.tailersByChatId.get(42).tick();
  };
  const commentary = (text: string) => record("response_item", {
    type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text }]
  });
  try {
    await record("event_msg", { type: "task_started", turn_id: "ongoing", turn_attribution: { parent_turn_id: "original-input" } });
    await commentary("Первое сообщение");
    await commentary("Обновление первого");
    const voiceDelivery = bridge.dispatchPromptToThread(42, thread, "Новое голосовое", [], "Новое голосовое");
    await voiceStarted;
    await commentary("Ответ после голосового");
    finishVoiceSend();
    await voiceDelivery;
    await commentary("Обновление после голосового");
    await bridge.dispatchPromptToThread(42, thread, "Новое текстовое", []);
    await commentary("Ответ после текста");
    await commentary("Обновление после текста");
    assert.equal(sent.length, 3);
    assert.match(sent[1], /^Вы сказали: Новое голосовое/);
    assert.doesNotMatch(sent[2], /Вы сказали/);
    assert.deepEqual(edits.map(([id]) => id), [1, 2, 3]);
    assert.match(edits[1][1], /^Вы сказали: Новое голосовое/);
  } finally {
    bridge.typingByChatId.get(42)?.stop();
    await bridge.stopTailer(42);
  }
});

test("long voice quotes fit the commentary limit and keep their formatting across final message chunks", async () => {
  const bridge = new TelegramCodexBridge(createConfig({})) as any;
  const sent: Array<{ text: string; entities: Array<{ type: string; offset: number; length: number }> }> = [];
  bridge.bot = {
    sendMessage: async (_id: number, text: string, options: any) => {
      sent.push({ text, entities: options?.entities ?? [] });
      return { message_id: sent.length };
    }
  };
  bridge.resolveOutgoingAttachments = async () => [];
  const transcript = "🎤".repeat(2600);
  const voice = { transcript, language: "ru" };
  await bridge.mirrorAssistantMessage(42, assistantMessage("commentary", "Работаю ".repeat(500)), null, voice);
  assert.ok(sent[0].text.startsWith("Вы сказали:"));
  assert.ok(sent[0].text.length <= 3500);
  await bridge.mirrorAssistantMessage(42, assistantMessage("final", "Готово"), null, voice);
  const quoted = sent.slice(1).map(({ text, entities }) => {
    assert.ok(text.length <= 3500);
    const italic = entities.find(entity => entity.type === "italic");
    return italic ? text.slice(italic.offset, italic.offset + italic.length) : "";
  }).join("");
  assert.equal(quoted, transcript);
});

test("bridge edits commentary without a label and sends the final answer separately", async () => {
  const bridge = new TelegramCodexBridge(createConfig({}));
  const sent: string[] = [];
  const edited: string[] = [];

  (bridge as any).bot = {
    editMessageText: async (text: string) => {
      edited.push(text);
      return true;
    },
    sendMessage: async (chatId: number, text: string) => {
      sent.push(text);
      return {
        chat: { id: chatId, type: "private" },
        message_id: sent.length,
        text
      };
    }
  };

  await (bridge as any).mirrorAssistantMessage(1, assistantMessage("commentary", "Шаг 1"), null);
  await (bridge as any).mirrorAssistantMessage(1, assistantMessage("commentary", "Шаг 2"), null);
  await (bridge as any).mirrorAssistantMessage(1, assistantMessage("final", "Готово"), null);
  await (bridge as any).mirrorAssistantMessage(1, assistantMessage("commentary", "Новый заход"), null);

  assert.deepEqual(sent, ["Шаг 1", "Готово", "Новый заход"]);
  assert.deepEqual(edited, ["Шаг 1\n\nШаг 2"]);
});

async function withEnv(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string>>,
  run: () => void | Promise<void>
): Promise<void> {
  const previous = new Map<string, string | undefined>();

  for (const key of ENV_KEYS) {
    previous.set(key, process.env[key]);
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      const value = overrides[key];
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    } else {
      delete process.env[key];
    }
  }

  try {
    await run();
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function createConfig(overrides: Partial<AppConfig>): AppConfig {
  return {
    allowedTelegramUserId: null,
    allowedTelegramUsername: null,
    botToken: "test-token",
    codexCliPath: "C:\\codex.exe",
    codexHome: "C:\\codex-home",
    codexIpcPipe: "\\\\.\\pipe\\codex-ipc",
    dataDir: "D:\\Fixture\\Bridge\\data-test",
    maxRecents: 12,
    pollIntervalMs: 1000,
    projectsPageSize: 8,
    projectsRoot: "D:\\Fixture",
    threadsPageSize: 8,
    uploadsRelativeDir: ".tg-codex\\uploads",
    voiceTranscriptionEnabled: false,
    voiceTranscriptionFfmpegPath: "ffmpeg",
    voiceTranscriptionLanguage: "ru",
    voiceTranscriptionModelPath: "D:\\Fixture\\Bridge\\models\\test.bin",
    voiceTranscriptionTimeoutMs: 1000,
    voiceTranscriptionUseGpu: false,
    ...overrides
  };
}

function assistantMessage(phase: AssistantMessage["phase"], text: string): AssistantMessage {
  return {
    fingerprint: `${phase}:${text}`,
    phase,
    text,
    timestamp: new Date().toISOString()
  };
}
