import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TelegramBotStore } from "./bot-store";
import { CodexCliBridge, CodexCliRun } from "./codex-cli";
import { CodexUsageReader } from "./codex-usage";
import { AppConfig } from "./config";
import { CodexIpcClient } from "./codex-ipc";
import { CodexSessionStore, SessionFileTailer } from "./codex-sessions";
import { notificationModeLabel, profileLabel, t, usageWindowLabel } from "./i18n";
import { isSameOrParentPath, normalizePath } from "./path-utils";
import TelegramBot, {
  CallbackQuery,
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  Message,
  SendMessageOptions,
  User
} from "./telegram-api";
import { AssistantMessage, LanguageCode, NotificationMode, ProfileId, ThreadInfo } from "./types";
import { LocalVoiceTranscriber, VoiceTranscriptionResult } from "./voice-transcriber";

interface ActiveCliRunState {
  run: CodexCliRun;
  threadId: string | null;
}

interface SavedTelegramAttachment {
  filePath: string;
  kind: "document" | "photo" | "voice";
  originalName: string;
}

interface OutgoingTelegramAttachment {
  filePath: string;
  kindHint: "auto" | "document" | "photo" | "voice";
}

export class TelegramCodexBridge {
  private readonly activeCliRunsByChatId = new Map<number, ActiveCliRunState>();
  private readonly bot: TelegramBot;
  private readonly cliBridge: CodexCliBridge;
  private readonly config: AppConfig;
  private readonly ipcClient: CodexIpcClient;
  private readonly pathByProjectKey = new Map<string, string>();
  private readonly projectKeyByPath = new Map<string, string>();
  private readonly sessions: CodexSessionStore;
  private readonly store: TelegramBotStore;
  private readonly tailersByChatId = new Map<number, SessionFileTailer>();
  private readonly usageReader: CodexUsageReader;
  private readonly voiceTranscriber: LocalVoiceTranscriber;
  private readonly deliveredFingerprintsByChatId = new Map<number, Set<string>>();

  constructor(config: AppConfig) {
    this.config = config;
    this.bot = new TelegramBot(config.botToken, { polling: false });
    this.cliBridge = new CodexCliBridge(config.codexCliPath);
    this.ipcClient = new CodexIpcClient(config.codexIpcPipe);
    this.sessions = new CodexSessionStore(config.codexHome);
    this.store = new TelegramBotStore(config.dataDir, config.maxRecents);
    this.usageReader = new CodexUsageReader(config.codexHome);
    this.voiceTranscriber = new LocalVoiceTranscriber({
      dataDir: config.dataDir,
      enabled: config.voiceTranscriptionEnabled,
      ffmpegPath: config.voiceTranscriptionFfmpegPath,
      language: config.voiceTranscriptionLanguage,
      modelPath: config.voiceTranscriptionModelPath,
      timeoutMs: config.voiceTranscriptionTimeoutMs,
      useGpu: config.voiceTranscriptionUseGpu
    });
  }

  async start(): Promise<void> {
    await this.store.init();
    await this.ipcClient.connect().catch(() => {
      // The bridge retries on demand.
    });

    this.bot.on("polling_error", (error) => {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      process.stderr.write(`[telegram polling error] ${message}\n`);
    });

    this.bot.on("webhook_error", (error) => {
      const message = error instanceof Error ? error.stack || error.message : String(error);
      process.stderr.write(`[telegram webhook error] ${message}\n`);
    });

    this.bot.onText(/^\/start(?:@\w+)?(?:\s+.*)?$/i, (message) => {
      void this.handleStart(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/projects(?:@\w+)?$/i, (message) => {
      void this.handleProjectsCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/chats(?:@\w+)?$/i, (message) => {
      void this.handleChatsCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/last(?:@\w+)?$/i, (message) => {
      void this.handleLastCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/refresh(?:@\w+)?$/i, (message) => {
      void this.handleRefreshCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/status(?:@\w+)?$/i, (message) => {
      void this.handleStatusCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/usage(?:@\w+)?$/i, (message) => {
      void this.handleUsageCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/where(?:@\w+)?$/i, (message) => {
      void this.handleWhereCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/panic(?:@\w+)?$/i, (message) => {
      void this.handlePanicCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/search(?:@\w+)?(?:\s+(.+))?$/i, (message, match) => {
      void this.handleSearchCommand(message.chat.id, message.from, match?.[1] ?? null).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/new(?:@\w+)?(?:\s+([\s\S]+))?$/i, (message, match) => {
      void this.handleNewCommand(message.chat.id, message.from, match?.[1] ?? null).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });

    this.bot.on("callback_query", (query) => {
      const chatId = query.message?.chat.id;
      void this.handleCallbackQuery(query).catch((error) => this.handleHandlerError(chatId, error));
    });

    this.bot.on("message", (message) => {
      const username = message.from?.username || "";
      const preview = message.text || message.caption || "";
      process.stdout.write(
        `[telegram update] chat=${message.chat.id} from=${message.from?.id ?? "unknown"} username=${username || "<empty>"} text=${JSON.stringify(preview)}\n`
      );

      if (message.text?.startsWith("/")) {
        return;
      }

      if (message.photo?.length || message.document || message.voice) {
        void this.handleAttachmentMessage(message).catch((error) => this.handleHandlerError(message.chat.id, error));
        return;
      }

      if (!message.text) {
        return;
      }

      void this.handlePlainText(message.chat.id, message.from, message.text).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });

    await this.bot.deleteWebHook();
    await this.bot.startPolling();
    await this.restoreTailers();
  }

  private async handleAttachmentMessage(message: Message): Promise<void> {
    if (!this.isAuthorized(message.from)) {
      this.logUnauthorized(message.from);
      return;
    }

    const chatId = message.chat.id;
    const state = await this.store.getChatState(chatId);
    const selectedThread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const projectPath = selectedThread?.cwd || state.selectedProjectPath;

    if (!projectPath) {
      await this.bot.sendMessage(chatId, "First choose a project. Then you can send a file, photo, or voice message and I will drop it into that workspace.");
      return;
    }

    const saved = await this.saveTelegramAttachment(message, projectPath);
    const voiceTranscription = saved.kind === "voice" ? await this.voiceTranscriber.transcribe(saved.filePath) : null;
    const prompt = buildAttachmentPrompt(saved.filePath, saved.kind, saved.originalName, message.caption || null, voiceTranscription);
    const shouldAttachImage = saved.kind === "photo" || isSupportedInputImagePath(saved.filePath);

    if (state.pendingAction?.type === "search") {
      await this.store.setPendingAction(chatId, null);
      await this.bot.sendMessage(chatId, "Search mode was cancelled because you sent an attachment. I will forward it to Codex instead.");
    }

    if (state.pendingAction?.type === "new-chat" || !state.selectedThreadId) {
      await this.store.setPendingAction(chatId, null);
      await this.startNewChat(chatId, prompt, shouldAttachImage ? [saved.filePath] : []);
      return;
    }

    if (!selectedThread) {
      await this.bot.sendMessage(chatId, "The selected chat is no longer available. Refresh and select it again.");
      return;
    }

    await this.dispatchPromptToThread(chatId, selectedThread, prompt, shouldAttachImage ? [saved.filePath] : []);
  }

  private async handleCallbackQuery(query: CallbackQuery): Promise<void> {
    if (!this.isAuthorized(query.from)) {
      if (query.id) {
        await this.bot.answerCallbackQuery(query.id, { text: "Access denied." });
      }
      return;
    }

    const chatId = query.message?.chat.id;
    if (!chatId || !query.data) {
      return;
    }

    try {
      const data = query.data;

      if (data === "noop") {
        // Marker button.
      } else if (data === "menu") {
        await this.store.setPendingAction(chatId, null);
        await this.renderMainMenu(chatId, query.message?.message_id);
      } else if (data === "last") {
        await this.sendLastReply(chatId);
      } else if (data === "refresh") {
        await this.refreshState(chatId);
        await this.renderMainMenu(chatId, query.message?.message_id, "Lists refreshed.");
      } else if (data === "status") {
        await this.sendStatus(chatId);
      } else if (data === "where") {
        await this.sendWhere(chatId);
      } else if (data === "panic") {
        await this.resetChatState(chatId, "Everything was reset for this Telegram chat.");
      } else if (data === "interrupt") {
        await this.handleInterrupt(chatId);
      } else if (data === "recents") {
        await this.renderRecents(chatId, query.message?.message_id);
      } else if (data === "favorites") {
        await this.renderFavorites(chatId, query.message?.message_id);
      } else if (data === "search") {
        await this.store.setPendingAction(chatId, "search");
        await this.sendOrEditMessage(chatId, "Send a search query. I will look through local projects and Codex chats.", {
          messageId: query.message?.message_id,
          reply_markup: {
            inline_keyboard: [[{ callback_data: "menu", text: "Back" }]]
          }
        });
      } else if (data === "newchat") {
        await this.prepareNewChat(chatId, query.message?.message_id);
      } else if (data === "settings") {
        await this.renderSettingsMenu(chatId, query.message?.message_id);
      } else if (data === "language") {
        await this.renderLanguageMenu(chatId, query.message?.message_id);
      } else if (data.startsWith("language:set:")) {
        const language = normalizeLanguageCode(data.slice("language:set:".length));
        await this.store.setLanguage(chatId, language);
        await this.renderSettingsMenu(chatId, query.message?.message_id, t(language, "language.changed"));
      } else if (data === "usage") {
        await this.sendUsage(chatId);
      } else if (data === "notify") {
        await this.renderNotificationMenu(chatId, query.message?.message_id);
      } else if (data.startsWith("notify:set:")) {
        const mode = normalizeNotificationMode(data.slice("notify:set:".length));
        await this.store.setNotificationMode(chatId, mode);
        const state = await this.store.getChatState(chatId);
        await this.renderMainMenu(chatId, query.message?.message_id, t(state.language, "notify.changed", {
          mode: notificationModeLabel(state.language, mode)
        }));
      } else if (data === "profile") {
        await this.renderProfileMenu(chatId, query.message?.message_id);
      } else if (data.startsWith("profile:set:")) {
        const profileId = normalizeProfileId(data.slice("profile:set:".length));
        await this.store.setProfileId(chatId, profileId);
        const state = await this.store.getChatState(chatId);
        await this.renderMainMenu(chatId, query.message?.message_id, t(state.language, "profile.changed", {
          profile: profileLabel(state.language, profileId)
        }));
      } else if (data === "pinproj") {
        await this.togglePinnedProject(chatId, query.message?.message_id);
      } else if (data === "favthread") {
        await this.toggleFavoriteThread(chatId, query.message?.message_id);
      } else if (data.startsWith("projects:")) {
        const page = Number(data.split(":")[1] ?? "0");
        await this.renderProjects(chatId, page, query.message?.message_id);
      } else if (data.startsWith("project:")) {
        await this.selectProject(chatId, data.slice("project:".length), query.message?.message_id);
      } else if (data.startsWith("threads:")) {
        const [, projectKey, rawPage] = data.split(":");
        await this.renderThreads(chatId, projectKey, Number(rawPage ?? "0"), query.message?.message_id);
      } else if (data.startsWith("thread:")) {
        await this.selectThread(chatId, data.slice("thread:".length));
      }

      if (query.id) {
        await this.bot.answerCallbackQuery(query.id);
      }
    } catch (error) {
      if (query.id) {
        const message = error instanceof Error ? error.message : String(error);
        await this.bot.answerCallbackQuery(query.id, { text: message.slice(0, 180) });
      }
    }
  }

  private async handleChatsCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedProjectPath) {
      await this.renderProjects(chatId, 0);
      return;
    }

    await this.renderThreads(chatId, this.getProjectKey(state.selectedProjectPath), 0);
  }

  private async handleInterrupt(chatId: number): Promise<void> {
    const activeCliRun = this.activeCliRunsByChatId.get(chatId);
    if (activeCliRun) {
      activeCliRun.run.interrupt();
      await this.bot.sendMessage(chatId, "Active local Codex CLI run was interrupted.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, "Chat is not selected yet. Pick a project and a chat first.");
      return;
    }

    await this.ipcClient.interruptTurn(state.selectedThreadId);
    await this.bot.sendMessage(chatId, "Interrupt signal sent to the selected Codex chat.");
  }

  private async handleLastCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendLastReply(chatId);
  }

  private async handleNewCommand(chatId: number, from: User | undefined, prompt: string | null): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    if (prompt && prompt.trim()) {
      await this.startNewChat(chatId, prompt.trim(), []);
      return;
    }

    await this.prepareNewChat(chatId);
  }

  private async handlePlainText(chatId: number, from: User | undefined, text: string): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (state.pendingAction?.type === "search") {
      await this.store.setPendingAction(chatId, null);
      await this.performSearch(chatId, trimmed);
      return;
    }

    if (state.pendingAction?.type === "new-chat") {
      await this.store.setPendingAction(chatId, null);
      await this.startNewChat(chatId, trimmed, []);
      return;
    }

    if (!state.selectedThreadId) {
      if (state.selectedProjectPath) {
        await this.startNewChat(chatId, trimmed, []);
        return;
      }

      await this.bot.sendMessage(chatId, "First choose a project. After that, plain text can create a new chat or continue the selected one.");
      return;
    }

    const thread = await this.sessions.getThread(state.selectedThreadId);
    if (!thread) {
      await this.bot.sendMessage(chatId, "The selected Codex chat was not found. Refresh and select it again.");
      return;
    }

    await this.dispatchPromptToThread(chatId, thread, trimmed, []);
  }

  private async handlePanicCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.resetChatState(chatId, "Everything was reset for this Telegram chat.");
  }

  private async handleProjectsCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.renderProjects(chatId, 0);
  }

  private async handleRefreshCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.refreshState(chatId);
    await this.renderMainMenu(chatId, undefined, "Lists refreshed.");
  }

  private async handleSearchCommand(chatId: number, from: User | undefined, query: string | null): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    if (query && query.trim()) {
      await this.performSearch(chatId, query.trim());
      return;
    }

    await this.store.setPendingAction(chatId, "search");
    await this.bot.sendMessage(chatId, "Send a search query and I will look through local projects and Codex chats.");
  }

  private async handleStart(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      await this.bot.sendMessage(chatId, "Access denied.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (state.selectedThreadId) {
      const thread = await this.sessions.getThread(state.selectedThreadId);
      if (thread) {
        await this.startTailer(chatId, thread);
      }
    }

    await this.renderMainMenu(chatId);
  }

  private async handleStatusCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendStatus(chatId);
  }

  private async handleUsageCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendUsage(chatId);
  }

  private async handleWhereCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendWhere(chatId);
  }

  private async prepareNewChat(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    if (!state.selectedProjectPath) {
      await this.renderProjects(chatId, 0, messageId);
      return;
    }

    await this.store.setPendingAction(chatId, "new-chat");
    await this.sendOrEditMessage(chatId, `Send the first message for a new Codex chat in:\n${state.selectedProjectPath}`, {
      messageId,
      reply_markup: {
        inline_keyboard: [[{ callback_data: "menu", text: t(lang, "back") }]]
      }
    });
  }

  private async dispatchPromptToThread(chatId: number, thread: ThreadInfo, prompt: string, imagePaths: string[]): Promise<void> {
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    const cwd = thread.cwd || state.selectedProjectPath;
    if (!cwd) {
      await this.bot.sendMessage(chatId, "The selected chat has no working directory, so it cannot be started from Telegram.");
      return;
    }

    if (thread.transportKind === "ipc" && imagePaths.length > 0) {
      await this.bot.sendMessage(
        chatId,
        "Images are forwarded through the local Codex CLI so Codex receives the actual image, not just a file path."
      );
      await this.startCliResume(chatId, thread, prompt, imagePaths);
      return;
    }

    if (thread.transportKind === "ipc") {
      const response = await this.ipcClient.sendUserMessage(thread.id, cwd, prompt);
      if (response.resultType === "success") {
        await this.bot.sendMessage(chatId, `Sent to Codex Desktop: ${thread.title}`);
        return;
      }

      if (response.error?.includes("no-client-found")) {
        await this.bot.sendMessage(
          chatId,
          "This desktop chat is not currently owned by an open Codex window. I will continue it through the local Codex CLI instead."
        );
        await this.startCliResume(chatId, thread, prompt, imagePaths);
        return;
      }

      await this.bot.sendMessage(chatId, `Codex IPC error: ${response.error ?? "unknown error"}`);
      return;
    }

    await this.startCliResume(chatId, thread, prompt, imagePaths);
  }

  private async performSearch(chatId: number, query: string): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const normalizedQuery = query.toLowerCase();
    const [projects, threads] = await Promise.all([
      this.sessions.listProjects(this.config.projectsRoot),
      this.sessions.listThreads()
    ]);

    const matchedProjects = projects
      .filter((project) => project.name.toLowerCase().includes(normalizedQuery) || project.path.toLowerCase().includes(normalizedQuery))
      .slice(0, 6);

    const matchedThreads = threads
      .filter((thread) =>
        [thread.title, thread.cwd || "", thread.firstUserMessage || "", thread.lastUserMessage || ""]
          .join("\n")
          .toLowerCase()
          .includes(normalizedQuery)
      )
      .slice(0, 8);

    const rows: InlineKeyboardButton[][] = [];

    for (const thread of matchedThreads) {
      rows.push([{ callback_data: `thread:${thread.id}`, text: `[chat] ${truncateLabel(thread.title, 40)}` }]);
    }

    for (const project of matchedProjects) {
      rows.push([
        {
          callback_data: `project:${this.getProjectKey(project.path)}`,
          text: `[project] ${truncateLabel(project.name, 38)}`
        }
      ]);
    }

    if (rows.length === 0) {
      await this.bot.sendMessage(chatId, t(lang, "search.empty", { query }));
      return;
    }

    rows.push([{ callback_data: "menu", text: t(lang, "back") }]);

    await this.bot.sendMessage(chatId, t(lang, "search.results", { query }), {
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async refreshState(chatId: number): Promise<void> {
    await this.sessions.refresh();

    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      return;
    }

    const thread = await this.sessions.getThread(state.selectedThreadId);
    if (!thread) {
      await this.stopTailer(chatId);
      await this.store.updateChatState(chatId, (mutable) => {
        mutable.selectedThreadId = null;
      });
      return;
    }

    await this.startTailer(chatId, thread);
  }

  private async renderFavorites(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const favoriteThreads = (await Promise.all(state.favoriteThreadIds.map((threadId) => this.sessions.getThread(threadId)))).filter(
      (thread): thread is ThreadInfo => Boolean(thread)
    );
    const rows: InlineKeyboardButton[][] = [];

    for (const thread of favoriteThreads) {
      rows.push([{ callback_data: `thread:${thread.id}`, text: `[chat] ${truncateLabel(thread.title, 40)}` }]);
    }

    for (const projectPath of state.pinnedProjectPaths) {
      rows.push([
        {
          callback_data: `project:${this.getProjectKey(projectPath)}`,
          text: `[project] ${truncateLabel(path.basename(projectPath), 38)}`
        }
      ]);
    }

    if (rows.length === 0) {
      rows.push([{ callback_data: "menu", text: t(lang, "back") }]);
      await this.sendOrEditMessage(chatId, t(lang, "favorites.empty"), {
        messageId,
        reply_markup: {
          inline_keyboard: rows
        }
      });
      return;
    }

    rows.push([{ callback_data: "menu", text: t(lang, "back") }]);
    await this.sendOrEditMessage(chatId, t(lang, "favorites"), {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderMainMenu(chatId: number, messageId?: number, notice?: string): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const selectedThread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const selectedProject = selectedThread?.cwd || state.selectedProjectPath || t(lang, "project.none");
    const selectedThreadText = selectedThread?.title || state.selectedThreadId || t(lang, "chat.none");
    const transportText = selectedThread ? describeTransport(selectedThread, lang) : t(lang, "chat.none");
    const activeCliRun = this.activeCliRunsByChatId.has(chatId) ? "running" : "idle";

    const lines = [
      notice ?? t(lang, "app.ready"),
      "",
      `${t(lang, "project")}: ${selectedProject}`,
      `${t(lang, "chat")}: ${selectedThreadText}`,
      `${t(lang, "transport")}: ${transportText}`,
      `${t(lang, "notify")}: ${notificationModeLabel(lang, state.notificationMode)}`,
      `${t(lang, "profile")}: ${profileLabel(lang, state.profileId)}`,
      `${t(lang, "cli.run")}: ${activeCliRun}`,
      state.pendingAction ? `Awaiting: ${state.pendingAction.type}` : null,
      "",
      "Send plain text after selecting a chat.",
      "If only a project is selected, the next plain text message will create a new chat there.",
      "Photos, files, and voice messages are saved into the selected project and then forwarded to Codex.",
      "When Codex replies with a local file path or markdown file link inside the selected project, I upload it back to Telegram."
    ]
      .filter(Boolean)
      .join("\n");

    const keyboard: InlineKeyboardButton[][] = [
      [
        { callback_data: "projects:0", text: t(lang, "projects") },
        { callback_data: state.selectedProjectPath ? `threads:${this.getProjectKey(state.selectedProjectPath)}:0` : "projects:0", text: t(lang, "chats") },
        { callback_data: "newchat", text: t(lang, "new.chat") }
      ],
      [
        { callback_data: "recents", text: t(lang, "recents") },
        { callback_data: "favorites", text: t(lang, "favorites") },
        { callback_data: "search", text: t(lang, "search") }
      ],
      [
        { callback_data: "last", text: t(lang, "last.reply") },
        { callback_data: "where", text: t(lang, "where") },
        { callback_data: "refresh", text: t(lang, "refresh") }
      ],
      [
        { callback_data: "settings", text: t(lang, "settings") },
        { callback_data: "usage", text: t(lang, "balance") },
        { callback_data: "status", text: t(lang, "status") }
      ]
    ];

    if (state.selectedProjectPath || state.selectedThreadId) {
      keyboard.push([
        {
          callback_data: "pinproj",
          text: state.selectedProjectPath && state.pinnedProjectPaths.includes(state.selectedProjectPath) ? t(lang, "unpin.project") : t(lang, "pin.project")
        },
        {
          callback_data: "favthread",
          text: state.selectedThreadId && state.favoriteThreadIds.includes(state.selectedThreadId) ? t(lang, "unstar.chat") : t(lang, "star.chat")
        }
      ]);
    }

    if (state.selectedThreadId || this.activeCliRunsByChatId.has(chatId)) {
      keyboard.push([
        { callback_data: "interrupt", text: t(lang, "interrupt") },
        { callback_data: "panic", text: t(lang, "panic") }
      ]);
    } else {
      keyboard.push([{ callback_data: "panic", text: t(lang, "panic") }]);
    }

    await this.sendOrEditMessage(chatId, lines, {
      messageId,
      reply_markup: {
        inline_keyboard: keyboard
      }
    });
  }

  private async renderSettingsMenu(chatId: number, messageId?: number, notice?: string): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const lines = [
      notice ?? t(lang, "settings.title"),
      "",
      `${t(lang, "language")}: ${lang.toUpperCase()}`,
      `${t(lang, "notify")}: ${notificationModeLabel(lang, state.notificationMode)}`,
      `${t(lang, "profile")}: ${profileLabel(lang, state.profileId)}`
    ].join("\n");

    await this.sendOrEditMessage(chatId, lines, {
      messageId,
      reply_markup: {
        inline_keyboard: [
          [{ callback_data: "language", text: t(lang, "language") }],
          [{ callback_data: "notify", text: t(lang, "notify") }],
          [{ callback_data: "profile", text: t(lang, "profile") }],
          [{ callback_data: "menu", text: t(lang, "back") }]
        ]
      }
    });
  }

  private async renderLanguageMenu(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;

    await this.sendOrEditMessage(chatId, t(lang, "language.choose"), {
      messageId,
      reply_markup: {
        inline_keyboard: [
          [{ callback_data: "language:set:ru", text: `${lang === "ru" ? "[x]" : "[ ]"} ${t(lang, "language.ru")}` }],
          [{ callback_data: "language:set:en", text: `${lang === "en" ? "[x]" : "[ ]"} ${t(lang, "language.en")}` }],
          [{ callback_data: "settings", text: t(lang, "back") }]
        ]
      }
    });
  }

  private async renderNotificationMenu(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const rows: InlineKeyboardButton[][] = [
      [{ callback_data: "notify:set:all", text: `${state.notificationMode === "all" ? "[x]" : "[ ]"} ${t(lang, "notify.all")}` }],
      [{ callback_data: "notify:set:final", text: `${state.notificationMode === "final" ? "[x]" : "[ ]"} ${t(lang, "notify.final")}` }],
      [{ callback_data: "notify:set:mute", text: `${state.notificationMode === "mute" ? "[x]" : "[ ]"} ${t(lang, "notify.mute")}` }],
      [{ callback_data: "settings", text: t(lang, "back") }]
    ];

    await this.sendOrEditMessage(chatId, t(lang, "notify.choose"), {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderProfileMenu(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const rows: InlineKeyboardButton[][] = [
      [{ callback_data: "profile:set:default", text: `${state.profileId === "default" ? "[x]" : "[ ]"} ${t(lang, "profile.default")}` }],
      [{ callback_data: "profile:set:fast", text: `${state.profileId === "fast" ? "[x]" : "[ ]"} ${t(lang, "profile.fast")}` }],
      [{ callback_data: "profile:set:deep", text: `${state.profileId === "deep" ? "[x]" : "[ ]"} ${t(lang, "profile.deep")}` }],
      [{ callback_data: "settings", text: t(lang, "back") }]
    ];

    await this.sendOrEditMessage(chatId, t(lang, "profile.choose"), {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderProjects(chatId: number, page: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const pinned = new Set(state.pinnedProjectPaths.map((value) => value.toLowerCase()));
    const projects = prioritizeProjects(await this.sessions.listProjects(this.config.projectsRoot), pinned);
    const pageSize = this.config.projectsPageSize;
    const totalPages = Math.max(1, Math.ceil(Math.max(projects.length, 1) / pageSize));
    const currentPage = clampPage(page, totalPages);
    const visibleProjects = paginate(projects, currentPage, pageSize);

    const rows: InlineKeyboardButton[][] = visibleProjects.map((project) => {
      const key = this.getProjectKey(project.path);
      const isPinned = pinned.has(project.path.toLowerCase());
      const isSelected = normalizeForCompare(state.selectedProjectPath) === normalizeForCompare(project.path);
      const suffix = project.threadCount > 0 ? ` (${project.threadCount})` : "";
      return [
        {
          callback_data: `project:${key}`,
          text: `${isSelected ? "[x]" : "[ ]"}${isPinned ? "[P]" : ""} ${truncateLabel(project.name, 28)}${suffix}`
        }
      ];
    });

    rows.push(buildProjectsPagerRow(currentPage, totalPages, lang));
    rows.push([
      { callback_data: "search", text: t(lang, "search") },
      { callback_data: "menu", text: t(lang, "back") }
    ]);

    const text = [
      t(lang, "projects.on", { root: this.config.projectsRoot }),
      "",
      t(lang, "page", { current: currentPage + 1, total: totalPages }),
      t(lang, "projects.hint")
    ].join("\n");

    await this.sendOrEditMessage(chatId, text, {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderRecents(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const recentThreads = (await Promise.all(state.recentThreadIds.map((threadId) => this.sessions.getThread(threadId)))).filter(
      (thread): thread is ThreadInfo => Boolean(thread)
    );
    const rows: InlineKeyboardButton[][] = [];

    for (const thread of recentThreads) {
      rows.push([{ callback_data: `thread:${thread.id}`, text: `[chat] ${truncateLabel(thread.title, 40)}` }]);
    }

    for (const projectPath of state.recentProjectPaths) {
      rows.push([
        {
          callback_data: `project:${this.getProjectKey(projectPath)}`,
          text: `[project] ${truncateLabel(path.basename(projectPath), 38)}`
        }
      ]);
    }

    if (rows.length === 0) {
      rows.push([{ callback_data: "menu", text: t(lang, "back") }]);
      await this.sendOrEditMessage(chatId, t(lang, "recents.empty"), {
        messageId,
        reply_markup: {
          inline_keyboard: rows
        }
      });
      return;
    }

    rows.push([{ callback_data: "menu", text: t(lang, "back") }]);
    await this.sendOrEditMessage(chatId, t(lang, "recents.title"), {
      messageId,
      reply_markup: {
        inline_keyboard: rows
      }
    });
  }

  private async renderThreads(chatId: number, projectKey: string, page: number, messageId?: number): Promise<void> {
    const projectPath = this.pathByProjectKey.get(projectKey) ?? null;
    if (!projectPath) {
      await this.bot.sendMessage(chatId, "Project was not found. Refresh the list and try again.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const favoriteThreadIds = new Set(state.favoriteThreadIds);
    const threads = await this.sessions.getThreadsForProject(projectPath);
    const pageSize = this.config.threadsPageSize;
    const totalPages = Math.max(1, Math.ceil(Math.max(threads.length, 1) / pageSize));
    const currentPage = clampPage(page, totalPages);
    const visibleThreads = paginate(threads, currentPage, pageSize);

    const rows: InlineKeyboardButton[][] = visibleThreads.map((thread) => [
      {
        callback_data: `thread:${thread.id}`,
        text: `${state.selectedThreadId === thread.id ? "[x]" : "[ ]"}${favoriteThreadIds.has(thread.id) ? "[F]" : ""}${thread.transportKind === "cli" ? "[C]" : ""} ${truncateLabel(thread.title, 28)}`
      }
    ]);

    if (threads.length === 0) {
      rows.push([{ callback_data: "newchat", text: t(lang, "new.chat") }]);
      rows.push([
        { callback_data: `project:${projectKey}`, text: t(lang, "project") },
        { callback_data: "menu", text: t(lang, "back") }
      ]);
      await this.sendOrEditMessage(
        chatId,
        t(lang, "projects.empty", { path: projectPath }),
        {
          messageId,
          reply_markup: {
            inline_keyboard: rows
          }
        }
      );
      return;
    }

    rows.push(buildThreadsPagerRow(projectKey, currentPage, totalPages, lang));
    rows.push([
      { callback_data: "newchat", text: t(lang, "new.chat") },
      { callback_data: "menu", text: t(lang, "back") }
    ]);

    await this.sendOrEditMessage(
      chatId,
      `${t(lang, "chats")}:\n${projectPath}\n\n${t(lang, "page", { current: currentPage + 1, total: totalPages })}\n[C] means CLI-capable session.`,
      {
        messageId,
        reply_markup: {
          inline_keyboard: rows
        }
      }
    );
  }

  private async resetChatState(chatId: number, notice: string): Promise<void> {
    const activeCliRun = this.activeCliRunsByChatId.get(chatId);
    if (activeCliRun) {
      activeCliRun.run.interrupt();
      this.activeCliRunsByChatId.delete(chatId);
    }

    await this.stopTailer(chatId);
    await this.store.clearSelection(chatId);
    await this.renderMainMenu(chatId, undefined, notice);
  }

  private async restoreTailers(): Promise<void> {
    const chatIds = await this.store.listChatIds();
    for (const chatId of chatIds) {
      const state = await this.store.getChatState(chatId);
      if (!state.selectedThreadId) {
        continue;
      }

      const thread = await this.sessions.getThread(state.selectedThreadId);
      if (!thread) {
        continue;
      }

      await this.startTailer(chatId, thread);
    }
  }

  private async saveTelegramAttachment(message: Message, projectPath: string): Promise<SavedTelegramAttachment> {
    const uploadsDirectory = path.join(projectPath, this.config.uploadsRelativeDir);
    await fs.mkdir(uploadsDirectory, { recursive: true });

    let fileId: string;
    let fileName: string;
    let kind: SavedTelegramAttachment["kind"];

    if (message.document) {
      fileId = message.document.file_id;
      fileName = sanitizeFileName(message.document.file_name || `document-${Date.now()}`);
      kind = "document";
    } else if (message.photo?.length) {
      const photo = message.photo[message.photo.length - 1];
      fileId = photo.file_id;
      fileName = `photo-${Date.now()}.jpg`;
      kind = "photo";
    } else if (message.voice) {
      fileId = message.voice.file_id;
      fileName = `voice-${Date.now()}${extensionForVoiceMimeType(message.voice.mime_type)}`;
      kind = "voice";
    } else {
      throw new Error("Unsupported attachment type.");
    }

    const link = await this.bot.getFileLink(fileId);
    const response = await fetch(link);
    if (!response.ok) {
      throw new Error(`Failed to download Telegram file: HTTP ${response.status}`);
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    const targetPath = path.join(uploadsDirectory, `${timestampForFileName()}-${fileName}`);
    await fs.writeFile(targetPath, buffer);

    return {
      filePath: targetPath,
      kind,
      originalName: fileName
    };
  }

  private async selectProject(chatId: number, projectKey: string, messageId?: number): Promise<void> {
    const projectPath = this.pathByProjectKey.get(projectKey) ?? null;
    if (!projectPath) {
      await this.bot.sendMessage(chatId, "Project was not found. Refresh the list and try again.");
      return;
    }

    await this.store.setSelectedProject(chatId, projectPath);
    await this.stopTailer(chatId);
    await this.renderThreads(chatId, projectKey, 0, messageId);
  }

  private async selectThread(chatId: number, threadId: string): Promise<void> {
    const thread = await this.sessions.getThread(threadId);
    if (!thread) {
      await this.bot.sendMessage(chatId, "Codex chat not found. Refresh and try again.");
      return;
    }

    const state = await this.store.setSelectedThread(chatId, thread.id, thread.cwd);
    const lang = state.language;
    await this.stopTailer(chatId);
    await this.startTailer(chatId, thread);

    const latestMessage = thread.lastAssistantMessage?.text || "No assistant messages yet in this chat.";
    const selectionText = [
      t(lang, "chat.selected", { title: thread.title }),
      thread.cwd ? `${t(lang, "project")}: ${thread.cwd}` : null,
      `${t(lang, "transport")}: ${describeTransport(thread, lang)}`,
      "",
      t(lang, "chat.latest"),
      "",
      latestMessage
    ]
      .filter(Boolean)
      .join("\n");

    await this.sendLongMessage(chatId, selectionText);
    await this.renderMainMenu(chatId);
  }

  private async sendLastReply(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, "No chat is selected yet.");
      return;
    }

    const thread = await this.sessions.getThread(state.selectedThreadId);
    if (!thread?.lastAssistantMessage) {
      await this.bot.sendMessage(chatId, "No assistant reply was found for the selected chat.");
      return;
    }

    await this.sendAssistantMessage(chatId, thread.lastAssistantMessage.text, thread.cwd || state.selectedProjectPath);
  }

  private async sendStatus(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const thread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const ipcReady = await this.ipcClient
      .connect()
      .then(() => true)
      .catch(() => false);

    const lines = [
      `Projects root: ${this.config.projectsRoot}`,
      `Codex home: ${this.config.codexHome}`,
      `Codex CLI: ${this.config.codexCliPath}`,
      `IPC pipe: ${this.config.codexIpcPipe}`,
      `IPC ready: ${ipcReady ? "yes" : "no"}`,
      `Voice transcription: ${this.config.voiceTranscriptionEnabled ? "enabled" : "disabled"}`,
      `Voice transcription GPU: ${this.config.voiceTranscriptionUseGpu ? "yes" : "no"}`,
      `Voice model: ${this.config.voiceTranscriptionModelPath}`,
      `${t(lang, "project")}: ${state.selectedProjectPath ?? t(lang, "project.none")}`,
      `${t(lang, "chat")}: ${thread?.title ?? state.selectedThreadId ?? t(lang, "chat.none")}`,
      `${t(lang, "transport")}: ${thread ? describeTransport(thread, lang) : t(lang, "chat.none")}`,
      `${t(lang, "notify")}: ${notificationModeLabel(lang, state.notificationMode)}`,
      `${t(lang, "profile")}: ${profileLabel(lang, state.profileId)}`,
      `Session file: ${thread?.sessionFilePath ?? "not found"}`,
      `Active CLI run: ${this.activeCliRunsByChatId.has(chatId) ? "yes" : "no"}`
    ];

    await this.bot.sendMessage(chatId, lines.join("\n"));
  }

  private async sendWhere(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const thread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;

    const lines = [
      `${t(lang, "project")}: ${state.selectedProjectPath ?? t(lang, "project.none")}`,
      `${t(lang, "chat")}: ${thread?.title ?? state.selectedThreadId ?? t(lang, "chat.none")}`,
      `Thread id: ${thread?.id ?? "not selected"}`,
      `${t(lang, "transport")}: ${thread ? describeTransport(thread, lang) : t(lang, "chat.none")}`,
      `Session file: ${thread?.sessionFilePath ?? "not found"}`
    ];

    await this.bot.sendMessage(chatId, lines.join("\n"));
  }

  private async sendUsage(chatId: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const snapshot = await this.usageReader.getLatestSnapshot();

    if (!snapshot) {
      await this.bot.sendMessage(chatId, t(lang, "balance.none"));
      return;
    }

    const lines = [
      t(lang, "balance.title"),
      snapshot.planType ? t(lang, "balance.plan", { plan: snapshot.planType }) : t(lang, "balance.plan", { plan: t(lang, "usage.plan.unknown") }),
      snapshot.primary
        ? t(lang, "balance.window", {
            label: usageWindowLabel(lang, snapshot.primary.windowMinutes),
            used: roundPercent(snapshot.primary.usedPercent),
            reset: formatResetTime(snapshot.primary.resetsAt, lang)
          })
        : null,
      snapshot.secondary
        ? t(lang, "balance.window", {
            label: usageWindowLabel(lang, snapshot.secondary.windowMinutes),
            used: roundPercent(snapshot.secondary.usedPercent),
            reset: formatResetTime(snapshot.secondary.resetsAt, lang)
          })
        : null,
      t(lang, "balance.updated", { time: formatUpdatedTime(snapshot.capturedAt, lang) })
    ]
      .filter(Boolean)
      .join("\n");

    await this.bot.sendMessage(chatId, lines);
  }

  private async sendAssistantMessage(chatId: number, text: string, projectPath: string | null): Promise<void> {
    await this.sendLongMessage(chatId, text);

    const attachments = await this.resolveOutgoingAttachments(text, projectPath);
    for (const attachment of attachments) {
      await this.sendOutgoingAttachment(chatId, attachment);
    }
  }

  private async resolveOutgoingAttachments(text: string, projectPath: string | null): Promise<OutgoingTelegramAttachment[]> {
    if (!projectPath) {
      return [];
    }

    const result: OutgoingTelegramAttachment[] = [];
    const seen = new Set<string>();

    for (const candidate of extractOutgoingFileCandidates(text)) {
      const filePath = normalizeLocalFileCandidate(candidate.filePath);
      if (!filePath || seen.has(normalizePath(filePath)) || !isSameOrParentPath(projectPath, filePath)) {
        continue;
      }

      let stat;
      try {
        stat = await fs.stat(filePath);
      } catch {
        continue;
      }

      if (!stat.isFile()) {
        continue;
      }

      seen.add(normalizePath(filePath));
      result.push({
        filePath,
        kindHint: candidate.kindHint
      });
    }

    return result;
  }

  private async sendOutgoingAttachment(chatId: number, attachment: OutgoingTelegramAttachment): Promise<void> {
    const kind = resolveOutgoingAttachmentKind(attachment);
    const caption = truncateCaption(path.basename(attachment.filePath));

    try {
      if (kind === "photo") {
        try {
          await this.bot.sendPhoto(chatId, attachment.filePath, { caption });
          return;
        } catch {
          await this.bot.sendDocument(chatId, attachment.filePath, { caption });
          return;
        }
      }

      if (kind === "voice") {
        try {
          await this.bot.sendVoice(chatId, attachment.filePath, { caption });
          return;
        } catch {
          await this.bot.sendDocument(chatId, attachment.filePath, { caption });
          return;
        }
      }

      await this.bot.sendDocument(chatId, attachment.filePath, { caption });
    } catch (error) {
      await this.bot.sendMessage(chatId, `Could not upload ${path.basename(attachment.filePath)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async sendLongMessage(chatId: number, text: string): Promise<void> {
    for (const part of splitText(text)) {
      await this.bot.sendMessage(chatId, part);
    }
  }

  private async sendOrEditMessage(
    chatId: number,
    text: string,
    options: Omit<SendMessageOptions, "reply_markup"> & {
      messageId?: number;
      reply_markup?: InlineKeyboardMarkup;
    }
  ): Promise<void> {
    if (options.messageId) {
      try {
        await this.bot.editMessageText(text, {
          chat_id: chatId,
          message_id: options.messageId,
          reply_markup: options.reply_markup
        });
        return;
      } catch {
        // Fall back to sending a fresh message.
      }
    }

    await this.bot.sendMessage(chatId, text, options);
  }

  private async startCliResume(chatId: number, thread: ThreadInfo, prompt: string, imagePaths: string[]): Promise<void> {
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    const cwd = thread.cwd || state.selectedProjectPath;
    if (!cwd) {
      await this.bot.sendMessage(chatId, "The selected chat has no working directory, so it cannot be resumed.");
      return;
    }

    const run = this.cliBridge.resumeSession({
      cwd,
      images: imagePaths,
      profileId: state.profileId,
      prompt,
      sessionId: thread.id
    });

    this.activeCliRunsByChatId.set(chatId, {
      run,
      threadId: thread.id
    });

    await this.startTailer(chatId, thread);
    void this.watchCliRun(chatId, thread.id, run);
    await this.bot.sendMessage(chatId, `Sent through local Codex CLI: ${thread.title}`);
  }

  private async startNewChat(chatId: number, prompt: string, imagePaths: string[]): Promise<void> {
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedProjectPath) {
      await this.bot.sendMessage(chatId, "Choose a project first. Then I can create a new chat there.");
      return;
    }

    const run = this.cliBridge.createSession({
      cwd: state.selectedProjectPath,
      images: imagePaths,
      profileId: state.profileId,
      prompt
    });

    this.activeCliRunsByChatId.set(chatId, {
      run,
      threadId: null
    });

    await this.bot.sendMessage(chatId, `Creating a new Codex chat in ${state.selectedProjectPath}...`);

    try {
      const threadId = await run.threadStarted;
      if (!threadId) {
        throw new Error("Codex CLI did not report a thread id for the new chat.");
      }

      const activeRun = this.activeCliRunsByChatId.get(chatId);
      if (activeRun) {
        activeRun.threadId = threadId;
      }

      await this.sessions.refresh();
      const thread = await this.waitForThread(threadId);
      if (!thread) {
        throw new Error(`The new Codex chat ${threadId} was created, but its session file was not discovered yet.`);
      }

      await this.selectThread(chatId, thread.id);
      void this.watchCliRun(chatId, thread.id, run);
    } catch (error) {
      this.activeCliRunsByChatId.delete(chatId);
      throw error;
    }
  }

  private async startTailer(chatId: number, thread: ThreadInfo): Promise<void> {
    if (!thread.sessionFilePath) {
      return;
    }

    await this.stopTailer(chatId);

    const delivered = this.deliveredFingerprintsByChatId.get(chatId) ?? new Set<string>();
    this.deliveredFingerprintsByChatId.set(chatId, delivered);
    if (thread.lastAssistantMessage) {
      delivered.add(thread.lastAssistantMessage.fingerprint);
    }

    const tailer = new SessionFileTailer({
      filePath: thread.sessionFilePath,
      onAssistantMessage: async (message) => {
        const activeState = await this.store.getChatState(chatId);
        if (activeState.selectedThreadId !== thread.id) {
          return;
        }

        const knownFingerprints = this.deliveredFingerprintsByChatId.get(chatId) ?? new Set<string>();
        if (knownFingerprints.has(message.fingerprint)) {
          return;
        }

        knownFingerprints.add(message.fingerprint);
        this.deliveredFingerprintsByChatId.set(chatId, knownFingerprints);

        if (!shouldMirrorMessage(activeState.notificationMode, message)) {
          return;
        }

        const prefix = message.phase === "commentary" ? "[Codex commentary]\n\n" : "";
        await this.sendAssistantMessage(chatId, `${prefix}${message.text}`, thread.cwd || activeState.selectedProjectPath);
      },
      pollIntervalMs: this.config.pollIntervalMs
    });

    await tailer.start();
    this.tailersByChatId.set(chatId, tailer);
  }

  private async stopTailer(chatId: number): Promise<void> {
    const tailer = this.tailersByChatId.get(chatId);
    if (!tailer) {
      return;
    }

    tailer.stop();
    this.tailersByChatId.delete(chatId);
  }

  private async toggleFavoriteThread(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, "Select a chat first.");
      return;
    }

    const favorite = await this.store.toggleFavoriteThread(chatId, state.selectedThreadId);
    await this.renderMainMenu(chatId, messageId, favorite ? t(state.language, "chat.starred") : t(state.language, "chat.unstarred"));
  }

  private async togglePinnedProject(chatId: number, messageId?: number): Promise<void> {
    const state = await this.store.getChatState(chatId);
    if (!state.selectedProjectPath) {
      await this.bot.sendMessage(chatId, "Select a project first.");
      return;
    }

    const pinned = await this.store.togglePinnedProject(chatId, state.selectedProjectPath);
    await this.renderMainMenu(chatId, messageId, pinned ? t(state.language, "projects.pinned") : t(state.language, "projects.unpinned"));
  }

  private async waitForThread(threadId: string, timeoutMs = 15000): Promise<ThreadInfo | null> {
    const startedAt = Date.now();

    while (Date.now() - startedAt < timeoutMs) {
      const thread = await this.sessions.getThread(threadId);
      if (thread) {
        return thread;
      }

      await delay(500);
      await this.sessions.refresh();
    }

    return null;
  }

  private async watchCliRun(chatId: number, threadId: string, run: CodexCliRun): Promise<void> {
    try {
      const result = await run.completed;
      await this.sessions.refresh();

      const activeRun = this.activeCliRunsByChatId.get(chatId);
      if (activeRun && activeRun.threadId === threadId) {
        this.activeCliRunsByChatId.delete(chatId);
      }

      if (result.interrupted) {
        return;
      }

      if (result.exitCode !== 0) {
        const detail = result.errorText || `Codex CLI exited with code ${result.exitCode}.`;
        await this.bot.sendMessage(chatId, `Codex CLI error: ${detail}`);
      }
    } catch (error) {
      this.activeCliRunsByChatId.delete(chatId);
      await this.bot.sendMessage(chatId, `Codex CLI failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private getProjectKey(projectPath: string): string {
    const existing = this.projectKeyByPath.get(projectPath);
    if (existing) {
      return existing;
    }

    const key = crypto.createHash("sha1").update(projectPath.toLowerCase()).digest("hex").slice(0, 10);
    this.projectKeyByPath.set(projectPath, key);
    this.pathByProjectKey.set(key, projectPath);
    return key;
  }

  private isAuthorized(from?: User): boolean {
    if (!from) {
      return false;
    }

    if (this.config.allowedTelegramUserId !== null && from.id === this.config.allowedTelegramUserId) {
      return true;
    }

    if (!from.username) {
      process.stdout.write(
        `[telegram auth] missing username for userId=${from.id}; set ALLOWED_TELEGRAM_USER_ID to allow numeric auth.\n`
      );
      return false;
    }

    if (!this.config.allowedTelegramUsername) {
      return false;
    }

    return (from.username || "").toLowerCase() === this.config.allowedTelegramUsername.toLowerCase();
  }

  private logUnauthorized(from?: User): void {
    process.stdout.write(
      `[telegram auth] unauthorized userId=${from?.id ?? "unknown"} username=${from?.username || "<empty>"}\n`
    );
  }

  private async handleHandlerError(chatId: number | undefined, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    process.stderr.write(`[telegram handler error] ${message}\n`);

    if (!chatId) {
      return;
    }

    try {
      await this.bot.sendMessage(chatId, `Bot error: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      // Ignore secondary Telegram send failures.
    }
  }
}

function buildAttachmentPrompt(
  filePath: string,
  kind: SavedTelegramAttachment["kind"],
  originalName: string,
  caption: string | null,
  voiceTranscription: VoiceTranscriptionResult | null
): string {
  const instruction =
    kind === "photo"
      ? "Use the local image and describe what you see or apply the user's request to it."
      : kind === "voice"
        ? voiceTranscription?.text
          ? "Use the local transcript as the primary content of this Telegram voice message. The original audio file is still available on disk if needed."
          : "This is a Telegram voice message saved as a local audio file. Local transcription did not produce text, so inspect the audio file if needed."
        : "Open the local file directly from disk and use it for the requested task.";

  const lines = [
    caption ? `User note: ${caption}` : "Please inspect the Telegram attachment.",
    `Local file: ${filePath}`,
    `Original file name: ${originalName}`,
    voiceTranscription?.text ? `Local voice transcript: ${voiceTranscription.text}` : null,
    voiceTranscription?.error ? `Local voice transcription error: ${voiceTranscription.error}` : null,
    voiceTranscription ? `Local voice transcription elapsed: ${voiceTranscription.elapsedMs} ms` : null,
    instruction
  ].filter(Boolean);

  return lines.join("\n");
}

function buildProjectsPagerRow(page: number, totalPages: number, language: LanguageCode): InlineKeyboardButton[] {
  const row: InlineKeyboardButton[] = [];

  if (page > 0) {
    row.push({ callback_data: `projects:${page - 1}`, text: language === "ru" ? "< Назад" : "< Prev" });
  }

  row.push({ callback_data: "noop", text: `${page + 1}/${totalPages}` });

  if (page + 1 < totalPages) {
    row.push({ callback_data: `projects:${page + 1}`, text: language === "ru" ? "Далее >" : "Next >" });
  }

  return row;
}

function buildThreadsPagerRow(projectKey: string, page: number, totalPages: number, language: LanguageCode): InlineKeyboardButton[] {
  const row: InlineKeyboardButton[] = [];

  if (page > 0) {
    row.push({ callback_data: `threads:${projectKey}:${page - 1}`, text: language === "ru" ? "< Назад" : "< Prev" });
  }

  row.push({ callback_data: "noop", text: `${page + 1}/${totalPages}` });

  if (page + 1 < totalPages) {
    row.push({ callback_data: `threads:${projectKey}:${page + 1}`, text: language === "ru" ? "Далее >" : "Next >" });
  }

  return row;
}

function clampPage(page: number, totalPages: number): number {
  if (!Number.isFinite(page) || page < 0) {
    return 0;
  }

  return Math.min(page, totalPages - 1);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extensionForVoiceMimeType(mimeType: string | undefined): string {
  if (mimeType?.toLowerCase().includes("mpeg")) {
    return ".mp3";
  }

  return ".ogg";
}

function extractOutgoingFileCandidates(text: string): OutgoingTelegramAttachment[] {
  const candidates: OutgoingTelegramAttachment[] = [];

  for (const line of linesOutsideCodeFences(text)) {
    for (const candidate of extractMarkdownFileCandidates(line)) {
      candidates.push(candidate);
    }

    const explicit = extractExplicitTelegramAttachmentCandidate(line);
    if (explicit) {
      candidates.push(explicit);
      continue;
    }

    const barePath = extractBareLocalFilePathLine(line);
    if (barePath) {
      candidates.push({
        filePath: barePath,
        kindHint: "auto"
      });
    }
  }

  return candidates;
}

function extractBareLocalFilePathLine(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || /[\t\n\r]/.test(trimmed)) {
    return null;
  }

  const cleaned = stripWrapping(trimmed);
  return looksLikeLocalPath(cleaned) ? cleaned : null;
}

function extractExplicitTelegramAttachmentCandidate(line: string): OutgoingTelegramAttachment | null {
  const match = line.match(
    /^\s*(?:telegram|send\s+to\s+telegram|telegram[-_\s]*(image|photo|file|document|voice)|attachment)\s*:\s*(.+?)\s*$/i
  );
  if (!match) {
    return null;
  }

  const rawKind = (match[1] || "").toLowerCase();
  const kindHint =
    rawKind === "image" || rawKind === "photo"
      ? "photo"
      : rawKind === "voice"
        ? "voice"
        : rawKind === "file" || rawKind === "document"
          ? "document"
          : "auto";

  return {
    filePath: match[2],
    kindHint
  };
}

function extractMarkdownFileCandidates(line: string): OutgoingTelegramAttachment[] {
  const result: OutgoingTelegramAttachment[] = [];
  const markdownLinkPattern = /(!?)\[[^\]]*]\(([^)\r\n]+)\)/g;

  for (const match of line.matchAll(markdownLinkPattern)) {
    const target = stripMarkdownLinkTitle(match[2]);
    if (!looksLikeLocalPath(stripWrapping(target))) {
      continue;
    }

    result.push({
      filePath: target,
      kindHint: match[1] === "!" ? "photo" : "auto"
    });
  }

  return result;
}

function linesOutsideCodeFences(text: string): string[] {
  const result: string[] = [];
  let insideFence = false;

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      insideFence = !insideFence;
      continue;
    }

    if (!insideFence) {
      result.push(line);
    }
  }

  return result;
}

function looksLikeLocalPath(value: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value) || /^file:/i.test(value);
}

function normalizeLocalFileCandidate(value: string): string | null {
  let cleaned = stripWrapping(value.trim());
  if (!cleaned) {
    return null;
  }

  if (/^file:/i.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      return null;
    }
  } else {
    try {
      cleaned = decodeURI(cleaned);
    } catch {
      // Keep the original path if it was not URI-encoded.
    }
  }

  if (!looksLikeLocalPath(cleaned) || !path.isAbsolute(cleaned)) {
    return null;
  }

  return path.resolve(cleaned);
}

function resolveOutgoingAttachmentKind(attachment: OutgoingTelegramAttachment): "document" | "photo" | "voice" {
  if (attachment.kindHint === "photo" || attachment.kindHint === "voice" || attachment.kindHint === "document") {
    return attachment.kindHint;
  }

  if (isTelegramPhotoPath(attachment.filePath)) {
    return "photo";
  }

  if (isTelegramVoicePath(attachment.filePath)) {
    return "voice";
  }

  return "document";
}

function isSupportedInputImagePath(filePath: string): boolean {
  return [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(filePath).toLowerCase());
}

function isTelegramPhotoPath(filePath: string): boolean {
  return [".jpg", ".jpeg", ".png", ".webp"].includes(path.extname(filePath).toLowerCase());
}

function isTelegramVoicePath(filePath: string): boolean {
  return [".oga", ".ogg", ".opus"].includes(path.extname(filePath).toLowerCase());
}

function stripMarkdownLinkTitle(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith("<")) {
    const closing = trimmed.indexOf(">");
    return closing > 0 ? trimmed.slice(0, closing + 1) : trimmed;
  }

  const titledMatch = trimmed.match(/^(.+?)\s+(?:"[^"]*"|'[^']*')$/);
  return titledMatch ? titledMatch[1] : trimmed;
}

function stripWrapping(value: string): string {
  let result = value.trim();
  if (result.startsWith("<") && result.endsWith(">")) {
    result = result.slice(1, -1).trim();
  }

  if (
    (result.startsWith("\"") && result.endsWith("\"")) ||
    (result.startsWith("'") && result.endsWith("'")) ||
    (result.startsWith("`") && result.endsWith("`"))
  ) {
    result = result.slice(1, -1).trim();
  }

  return result;
}

function truncateCaption(value: string, maxLength = 1024): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 3).trim()}...`;
}

function describeTransport(thread: ThreadInfo, language: LanguageCode): string {
  if (thread.transportKind === "ipc") {
    return language === "ru" ? "Desktop IPC (CLI fallback доступен)" : "Desktop IPC (CLI fallback available)";
  }

  return language === "ru" ? "Локальная CLI-сессия Codex" : "Local Codex CLI session";
}

function normalizeForCompare(value: string | null | undefined): string {
  return (value || "").trim().toLowerCase();
}

function normalizeLanguageCode(value: string): LanguageCode {
  return value === "en" ? "en" : "ru";
}

function normalizeNotificationMode(value: string): NotificationMode {
  return value === "final" || value === "mute" ? value : "all";
}

function normalizeProfileId(value: string): ProfileId {
  return value === "fast" || value === "deep" ? value : "default";
}

function paginate<T>(items: T[], page: number, pageSize: number): T[] {
  const start = page * pageSize;
  return items.slice(start, start + pageSize);
}

function prioritizeProjects<T extends { path: string }>(items: T[], pinnedPaths: Set<string>): T[] {
  const pinned: T[] = [];
  const regular: T[] = [];

  for (const item of items) {
    if (pinnedPaths.has(item.path.toLowerCase())) {
      pinned.push(item);
      continue;
    }

    regular.push(item);
  }

  return [...pinned, ...regular];
}

function sanitizeFileName(fileName: string): string {
  const normalized = fileName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim();
  return normalized || `file-${Date.now()}`;
}

function roundPercent(value: number): string {
  return String(Math.round(value));
}

function formatResetTime(value: string, language: LanguageCode): string {
  const date = new Date(value);
  const now = new Date();
  const locale = language === "ru" ? "ru-RU" : "en-US";
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (sameDay) {
    return date.toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  return date.toLocaleString(locale, {
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    month: "2-digit"
  });
}

function formatUpdatedTime(value: string, language: LanguageCode): string {
  const date = new Date(value);
  const locale = language === "ru" ? "ru-RU" : "en-US";
  return date.toLocaleString(locale, {
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    month: "2-digit"
  });
}

function shouldMirrorMessage(mode: NotificationMode, message: AssistantMessage): boolean {
  if (mode === "mute") {
    return false;
  }

  if (mode === "final") {
    return message.phase === "final" || message.phase === "unknown";
  }

  return true;
}

function splitText(text: string, maxLength = 3500): string[] {
  if (text.length <= maxLength) {
    return [text];
  }

  const result: string[] = [];
  let remaining = text;

  while (remaining.length > maxLength) {
    let splitIndex = remaining.lastIndexOf("\n", maxLength);
    if (splitIndex < maxLength / 2) {
      splitIndex = maxLength;
    }

    result.push(remaining.slice(0, splitIndex).trim());
    remaining = remaining.slice(splitIndex).trim();
  }

  if (remaining.length > 0) {
    result.push(remaining);
  }

  return result;
}

function timestampForFileName(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function truncateLabel(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  return `${value.slice(0, maxLength - 3).trim()}...`;
}
