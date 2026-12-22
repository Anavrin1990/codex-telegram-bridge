import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TelegramBotStore } from "./bot-store";
import { CodexCliBridge, CodexCliRun } from "./codex-cli";
import { hasCodexCliExecutable } from "./codex-cli-path";
import { DesktopChatCreator, StopResult } from "./codex-desktop-chats";
import { getCodexDesktopStatus, startCodexDesktop, stopCodexDesktop } from "./codex-desktop";
import { CodexUsageReader } from "./codex-usage";
import { AppConfig } from "./config";
import { CodexIpcClient } from "./codex-ipc";
import { readDesktopModelOptions } from "./codex-model-catalog";
import { CodexSessionStore, SessionFileTailer } from "./codex-sessions";
import { notificationModeLabel, profileLabel, t, usageWindowLabel } from "./i18n";
import { isSameOrParentPath, normalizePath } from "./path-utils";
import TelegramBot, {
  CallbackQuery,
  downloadTelegramFile,
  InlineKeyboardButton,
  InlineKeyboardMarkup,
  Message,
  SendMessageOptions,
  startTelegramPolling,
  TelegramMessageEntity,
  User
} from "./telegram-api";
import { AssistantMessage, DESKTOP_MODEL_ID, DESKTOP_REASONING_LEVELS, DesktopModelOverrides, DesktopReasoningLevel, LanguageCode, NotificationMode, PersistedChatState, ProfileId, SessionTurnEnd, SessionTurnStart, ThreadInfo } from "./types";
import { LocalVoiceTranscriber } from "./voice-transcriber";

interface ActiveCliRunState {
  run: CodexCliRun;
  threadId: string | null;
}

interface SavedTelegramAttachment {
  filePath: string;
  kind: "document" | "photo";
  originalName: string;
}

interface OutgoingTelegramAttachment {
  filePath: string;
  kindHint: "auto" | "document" | "photo" | "voice";
}

interface CommentaryDraftState {
  messageId: number;
  parts: string[];
}

interface TypingState {
  threadId: string | null;
  startedAt: number;
  continuedTurn: SessionTurnStart | null;
  stop: () => void;
}

interface VoiceReply {
  transcript: string;
  language: LanguageCode;
  threadId: string | null;
  startedAt: number;
  parentTurnId?: string;
}

interface ReplyInput {
  threadId: string;
  startedAt: number;
  continuedTurn: SessionTurnStart | null;
  voice?: VoiceReply;
}

export class TelegramCodexBridge {
  private readonly typingByChatId = new Map<number, TypingState>();
  private readonly pendingVoiceReplies = new Map<number, VoiceReply[]>();
  private readonly replyInputByChatId = new Map<number, ReplyInput>();
  private readonly desktopChats: DesktopChatCreator;
  private readonly stoppingThreads = new Set<string>();
  private readonly creatingChats = new Set<number>();
  private readonly activeCliRunsByChatId = new Map<number, ActiveCliRunState>();
  private readonly bot: TelegramBot;
  private readonly cliBridge: CodexCliBridge;
  private readonly commentaryDraftsByChatId = new Map<number, CommentaryDraftState>();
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
    this.desktopChats = new DesktopChatCreator(undefined, () => this.sessions.listDesktopContextIds());
    this.store = new TelegramBotStore(config.dataDir, config.maxRecents);
    this.usageReader = new CodexUsageReader(config.codexHome);
    this.voiceTranscriber = new LocalVoiceTranscriber({
      dataDir: config.dataDir,
      enabled: config.voiceTranscriptionEnabled,
      ffmpegPath: config.voiceTranscriptionFfmpegPath,
      language: config.voiceTranscriptionLanguage,
      modelPath: config.voiceTranscriptionModelPath,
      pythonPath: config.voiceTranscriptionPythonPath,
      cudaDllDir: config.voiceTranscriptionCudaDllDir,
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
    this.bot.onText(/^\/(?:unlink|panic)(?:@\w+)?$/i, (message) => {
      void this.handleUnlinkCommand(message.chat.id, message.from).catch((error) => this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/(model|reasoning)(?:@\w+)?(?:[ \t]+([^\r\n]*))?$/i, (message, match) => {
      if (!this.isAuthorized(message.from)) return;
      const field = match?.[1].toLowerCase() === "model" ? "model" : "thinking";
      void this.renderDesktopModelMenu(message.chat.id, field, match?.[2]?.trim()).catch(error =>
        this.handleHandlerError(message.chat.id, error));
    });
    this.bot.onText(/^\/codex[_-]?status(?:@\w+)?$/i, (message) => {
      void this.handleCodexStatusCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/codex[_-]?start(?:@\w+)?$/i, (message) => {
      void this.handleCodexStartCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/codex[_-]?stop(?:@\w+)?$/i, (message) => {
      void this.handleCodexStopCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/interrupt(?:@\w+)?$/i, (message) => {
      void this.handleInterruptCommand(message.chat.id, message.from).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/search(?:@\w+)?(?:\s+(.+))?$/i, (message, match) => {
      void this.handleSearchCommand(message.chat.id, message.from, match?.[1] ?? null).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });
    this.bot.onText(/^\/new(?:@\w+)?(?:\s+([\s\S]+))?$/i, (message, match) => {
      void this.handleNewCommand(message.chat.id, message.from, match?.[1] ?? null, message).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });

    this.bot.on("callback_query", (query) => {
      const chatId = query.message?.chat.id;
      void this.handleCallbackQuery(query).catch((error) => this.handleHandlerError(chatId, error));
    });

    this.bot.on("message", (message) => {
      const username = message.from?.username || "";
      process.stdout.write(
        `[telegram update] chat=${message.chat.id} from=${message.from?.id ?? "unknown"} username=${username || "<empty>"} text=<omitted>\n`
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

      void this.handlePlainText(message.chat.id, message.from, message.text, message).catch((error) =>
        this.handleHandlerError(message.chat.id, error)
      );
    });

    await startTelegramPolling(this.bot, buildTelegramCommands());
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
      await this.bot.sendMessage(chatId, "First choose a project. Then you can send a file, photo, or voice message.");
      return;
    }

    let prompt: string;
    let imagePaths: string[] = [];
    let voiceTranscript: string | undefined;
    if (message.voice) {
      const transcript = await this.transcribeTelegramVoice(chatId, message.voice.file_id, state.language);
      if (!transcript) return;
      voiceTranscript = transcript;
      prompt = message.caption ? `${message.caption}\n\n${transcript}` : transcript;
      prompt += `\n\n${this.telegramVoiceHistoryMarker(message)}${transcript.length}]`;
    } else {
      const saved = await this.saveTelegramAttachment(message, projectPath);
      prompt = buildAttachmentPrompt(saved.filePath, saved.kind, saved.originalName, message.caption || null);
      if (saved.kind === "photo" || isSupportedInputImagePath(saved.filePath)) imagePaths = [saved.filePath];
    }

    prompt = await this.withTelegramReplyContext(prompt, message, selectedThread?.sessionFilePath);
    if (!await this.sameDestination(chatId, state)) return;

    if (state.pendingAction?.type === "search") {
      await this.store.setPendingAction(chatId, null);
      await this.bot.sendMessage(chatId, "Search mode was cancelled because you sent an attachment. I will forward it to Codex instead.");
    }

    if (state.pendingAction?.type === "new-chat-cli") {
      await this.store.setPendingAction(chatId, null);
      await this.startNewCliChat(chatId, prompt, imagePaths, voiceTranscript);
      return;
    }
    if (state.pendingAction?.type === "new-chat" || !state.selectedThreadId) {
      await this.store.setPendingAction(chatId, null);
      await this.startNewChat(chatId, prompt, imagePaths, voiceTranscript);
      return;
    }

    if (!selectedThread) {
      await this.bot.sendMessage(chatId, "The selected chat is no longer available. Refresh and select it again.");
      return;
    }

    await this.dispatchPromptToThread(chatId, selectedThread, prompt, imagePaths, voiceTranscript);
  }

  // Download retries and local transcription may outlive an unlink or a chat switch.
  private async sameDestination(chatId: number, before: PersistedChatState): Promise<boolean> {
    const after = await this.store.getChatState(chatId);
    if (before.selectedThreadId === after.selectedThreadId && before.selectedProjectPath === after.selectedProjectPath &&
        before.pendingAction?.type === after.pendingAction?.type &&
        before.pendingAction?.createdAt === after.pendingAction?.createdAt) return true;
    await this.bot.sendMessage(chatId, before.language === "ru"
      ? "Выбор чата изменился во время обработки. Сообщение не отправлено."
      : "The chat selection changed during processing. The message was not forwarded.");
    return false;
  }

  private async transcribeTelegramVoice(chatId: number, fileId: string, language: LanguageCode): Promise<string | null> {
    if (!this.config.voiceTranscriptionEnabled) {
      await this.bot.sendMessage(chatId, language === "ru" ? "Распознавание голосовых отключено." : "Voice transcription is disabled.");
      return null;
    }
    const text = await this.recognizeTelegramVoice(fileId);
    if (text?.trim()) return text.trim();
    await this.bot.sendMessage(chatId, language === "ru"
      ? "Не удалось распознать голосовое. Попробуйте отправить новую запись."
      : "Could not transcribe the voice message. Try sending a new recording.");
    return null;
  }

  private async recognizeTelegramVoice(fileId: string): Promise<string | null> {
    const audio = await this.downloadTelegramFile(fileId);
    try {
      return (await this.voiceTranscriber.transcribe(audio)).text;
    } finally {
      audio.fill(0);
    }
  }

  private telegramVoiceHistoryMarker(message: Pick<Message, "chat" | "message_id">): string {
    const botId = this.config.botToken.match(/^(\d+):/)?.[1] ?? "0";
    return `[telegram-voice:${botId}:${message.chat.id}:${message.message_id}:`;
  }

  private async withTelegramReplyContext(prompt: string, message?: Message, sessionFilePath?: string | null): Promise<string> {
    const original = message?.reply_to_message;
    if (!original || original.chat.id !== message?.chat.id) return prompt;

    const text = original.text?.trim() || original.caption?.trim();
    const quote = message.quote?.text.trim();
    const kind = original.voice ? "voice" : original.photo?.length ? "photo" : original.document ? "document" : undefined;
    let transcript: string | null = null;
    if (original.voice) {
      if (sessionFilePath) {
        transcript = await this.sessions.findTelegramVoiceTranscript(sessionFilePath, this.telegramVoiceHistoryMarker(original))
          .catch(() => null);
      }
      if (!transcript && original.voice.file_id && this.config.voiceTranscriptionEnabled) {
        transcript = await this.recognizeTelegramVoice(original.voice.file_id).catch(() => null);
      }
    }
    const context = {
      messageId: original.message_id,
      text: text ? truncateLabel(text, 4096) : undefined,
      quote: quote && quote !== text ? truncateLabel(quote, 1024) : undefined,
      attachment: kind,
      voiceTranscript: transcript ? truncateLabel(transcript, 4096) : undefined,
      voiceTranscriptStatus: original.voice && !transcript ? "unavailable" : undefined
    };
    // Serialize the quote as data so line breaks cannot imitate the surrounding prompt structure.
    return `Контекст ответа в Telegram. Используй цитируемое сообщение как справку для текущего запроса.\n${JSON.stringify(context)}\n\nТекущее сообщение пользователя:\n${prompt}`;
  }

  private async handleCallbackQuery(query: CallbackQuery): Promise<void> {
    const authorized = this.isAuthorized(query.from);
    if (query.id) {
      // Acknowledge before loading local sessions. An expired acknowledgement cannot block the menu action.
      void this.bot.answerCallbackQuery(query.id, authorized ? undefined : { text: "Access denied." })
        .catch(() => undefined);
    }
    if (!authorized) {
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
      } else if (data === "unlink" || data === "panic") {
        await this.unlinkChat(chatId);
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
      } else if (data === "newchat-cli") {
        await this.prepareNewChat(chatId, query.message?.message_id, "cli");
      } else if (data === "settings") {
        await this.renderSettingsMenu(chatId, query.message?.message_id);
      } else if (data === "desktop-model") {
        await this.renderDesktopModelMenu(chatId, "model", undefined, query.message?.message_id);
      } else if (data === "desktop-reasoning") {
        await this.renderDesktopModelMenu(chatId, "thinking", undefined, query.message?.message_id);
      } else if (data.startsWith("mdl:")) {
        const [, threadId, token] = data.split(":");
        if (threadId && token) await this.renderDesktopModelMenu(chatId, "model", token, query.message?.message_id, threadId);
      } else if (data.startsWith("reasoning:")) {
        const [, threadId, value] = data.split(":");
        if (threadId && value) await this.renderDesktopModelMenu(chatId, "thinking", value, query.message?.message_id, threadId);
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

    } catch (error) {
      await this.handleHandlerError(chatId, error);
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
      this.pendingVoiceReplies.delete(chatId);
      this.replyInputByChatId.delete(chatId);
      this.typingByChatId.get(chatId)?.stop();
      await this.bot.sendMessage(chatId, "Active local Codex CLI run was interrupted.");
      return;
    }

    const state = await this.store.getChatState(chatId);
    if (!state.selectedThreadId) {
      await this.bot.sendMessage(chatId, "Chat is not selected yet. Pick a project and a chat first.");
      return;
    }

    const threadId = state.selectedThreadId;
    if (this.stoppingThreads.has(threadId)) return;
    this.stoppingThreads.add(threadId);
    const input = this.replyInputByChatId.get(chatId);
    const typing = this.typingByChatId.get(chatId);
    const isCurrent = async () => (await this.store.getChatState(chatId)).selectedThreadId === threadId &&
      this.replyInputByChatId.get(chatId) === input && !this.activeCliRunsByChatId.has(chatId);
    try {
      let outcome: StopResult | "sent" = "sent";
      try {
        await this.ipcClient.interruptTurn(threadId);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        // Never replay an interrupt after a timeout or an ambiguous disconnect.
        if (code === "ENOENT" || code === "ECONNREFUSED" ||
            (error instanceof Error && error.message.includes("no-client-found"))) {
          outcome = await this.desktopChats.requestStop(threadId, state.language, isCurrent)
            .catch(() => "unavailable" as const);
        } else {
          outcome = "unavailable";
        }
      }
      process.stdout.write(`[codex interrupt] outcome=${outcome}\n`);
      // A mirrored final response may already have cleared the original input.
      if ((await this.store.getChatState(chatId)).selectedThreadId !== threadId || this.activeCliRunsByChatId.has(chatId)) return;
      const currentInput = this.replyInputByChatId.get(chatId);
      if (currentInput && currentInput !== input) return;
      const currentTyping = this.typingByChatId.get(chatId);
      if (currentTyping && currentTyping !== typing) return;
      if (outcome === "sent" || outcome === "idle" || outcome === "stopped") {
        this.pendingVoiceReplies.delete(chatId);
        this.replyInputByChatId.delete(chatId);
        currentTyping?.stop();
      }
      await this.bot.sendMessage(chatId, t(state.language, `interrupt.${outcome}`));
    } finally {
      this.stoppingThreads.delete(threadId);
    }
  }

  private async handleInterruptCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.handleInterrupt(chatId);
  }

  private async handleCodexStartCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const status = await startCodexDesktop();
    await this.bot.sendMessage(chatId, formatCodexDesktopStatus("Codex start requested.", status));
  }

  private async handleCodexStatusCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const status = await getCodexDesktopStatus();
    await this.bot.sendMessage(chatId, formatCodexDesktopStatus("Codex status.", status));
  }

  private async handleCodexStopCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    const status = await stopCodexDesktop();
    await this.bot.sendMessage(chatId, formatCodexDesktopStatus("Codex stop requested.", status));
  }

  private async handleLastCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.sendLastReply(chatId);
  }

  private async handleNewCommand(chatId: number, from: User | undefined, prompt: string | null, message?: Message): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    if (prompt && prompt.trim()) {
      const before = message?.reply_to_message?.voice ? await this.store.getChatState(chatId) : null;
      const selectedThreadId = before?.selectedThreadId;
      const selectedThread = selectedThreadId ? await this.sessions.getThread(selectedThreadId) : null;
      const withContext = await this.withTelegramReplyContext(prompt.trim(), message, selectedThread?.sessionFilePath);
      if (before && !await this.sameDestination(chatId, before)) return;
      await this.startNewChat(chatId, withContext, []);
      return;
    }

    await this.prepareNewChat(chatId);
  }

  private async handlePlainText(chatId: number, from: User | undefined, text: string, message?: Message): Promise<void> {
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

    const thread = state.selectedThreadId ? await this.sessions.getThread(state.selectedThreadId) : null;
    const prompt = await this.withTelegramReplyContext(trimmed, message, thread?.sessionFilePath);
    if (message?.reply_to_message?.voice && !await this.sameDestination(chatId, state)) return;
    if (state.pendingAction?.type === "new-chat-cli") {
      await this.store.setPendingAction(chatId, null);
      await this.startNewCliChat(chatId, prompt, []);
      return;
    }
    if (state.pendingAction?.type === "new-chat") {
      await this.store.setPendingAction(chatId, null);
      await this.startNewChat(chatId, prompt, []);
      return;
    }

    if (!state.selectedThreadId) {
      if (state.selectedProjectPath) {
        await this.startNewChat(chatId, prompt, []);
        return;
      }

      await this.bot.sendMessage(chatId, "First choose a project. After that, plain text can create a new chat or continue the selected one.");
      return;
    }

    if (!thread) {
      await this.bot.sendMessage(chatId, "The selected Codex chat was not found. Refresh and select it again.");
      return;
    }

    await this.dispatchPromptToThread(chatId, thread, prompt, []);
  }

  private async handleUnlinkCommand(chatId: number, from?: User): Promise<void> {
    if (!this.isAuthorized(from)) {
      this.logUnauthorized(from);
      return;
    }

    await this.unlinkChat(chatId);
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

  private async prepareNewChat(chatId: number, messageId?: number, transport: "desktop" | "cli" = "desktop"): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    if (!state.selectedProjectPath) {
      await this.renderProjects(chatId, 0, messageId);
      return;
    }

    await this.store.setPendingAction(chatId, transport === "cli" ? "new-chat-cli" : "new-chat");
    const label = transport === "cli" ? "Codex CLI" : "Codex Desktop";
    await this.sendOrEditMessage(chatId, lang === "ru"
      ? `Отправьте первое сообщение для нового чата ${label} в:\n${state.selectedProjectPath}`
      : `Send the first message for a new ${label} chat in:\n${state.selectedProjectPath}`, {
      messageId,
      reply_markup: {
        inline_keyboard: [[{ callback_data: "menu", text: t(lang, "back") }]]
      }
    });
  }

  private async dispatchPromptToThread(chatId: number, thread: ThreadInfo, prompt: string, imagePaths: string[], voiceTranscript?: string): Promise<void> {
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

    if (thread.transportKind === "ipc") {
      const typing = this.startTyping(chatId, thread.id);
      const voice = voiceTranscript ? this.rememberVoiceReply(chatId, thread.id, state.language, voiceTranscript) : undefined;
      // Desktop can accept a prompt into a turn that is already running.
      // Telegram needs a new progress message even if no task_started event follows.
      const input: ReplyInput = {
        threadId: thread.id, startedAt: typing.startedAt, continuedTurn: typing.continuedTurn,
        voice
      };
      this.replyInputByChatId.set(chatId, input);
      this.commentaryDraftsByChatId.delete(chatId);
      let accepted = false;
      try {
        accepted = await this.dispatchDesktopPrompt(chatId, thread.id, cwd, prompt, imagePaths, state.language, voice, state.desktopOverrides?.[thread.id]);
      } finally {
        if (!accepted) {
          typing.stop();
          this.forgetVoiceReply(chatId, voice);
          if (this.replyInputByChatId.get(chatId) === input) this.replyInputByChatId.delete(chatId);
        }
      }
      return;
    }

    await this.startCliResume(chatId, thread, prompt, imagePaths, voiceTranscript);
  }

  private async dispatchDesktopPrompt(chatId: number, threadId: string, cwd: string, prompt: string, images: string[], language: LanguageCode, voice?: VoiceReply, overrides?: DesktopModelOverrides): Promise<boolean> {
    if (overrides?.model || overrides?.thinking) {
      // App Tools can override settings in the same Desktop thread. Legacy IPC only inherits its settings.
      const turnId = voice ? voice.parentTurnId = `mcp-turn-telegram-${crypto.randomUUID()}` : undefined;
      await this.desktopChats.sendMessage(threadId, prompt, images, turnId, overrides);
      return true;
    }
    const sendViaAppTools = () => voice
      ? this.desktopChats.sendMessage(threadId, prompt, images, voice.parentTurnId = `mcp-turn-telegram-${crypto.randomUUID()}`)
      : this.desktopChats.sendMessage(threadId, prompt, images);
    const response = await this.ipcClient.sendUserMessage(threadId, cwd, prompt, images).catch(error => {
      // These errors originate while opening the legacy pipe, before a prompt is written.
      if (error?.code === "ENOENT" || error?.code === "ECONNREFUSED") return null;
      throw error;
    });
    if (!response) {
      await sendViaAppTools();
      return true;
    }
    if (response.resultType === "success") {
      return true;
    }

    if (response.error?.includes("no-client-found")) {
      // A protocol mismatch can look like a missing window. Never start another
      // writer if the desktop still owns this thread.
      const owner = await this.ipcClient.discoverThreadOwner(threadId);
      if (owner) {
        await this.bot.sendMessage(chatId, language === "ru"
          ? "Окно Codex найдено, но не приняло запрос IPC. CLI не запущен, чтобы не создавать конфликт с открытым чатом."
          : "The Codex window owns this chat but did not accept the IPC request. CLI was not started to avoid a conflicting writer.");
        return false;
      }
      await sendViaAppTools();
      return true;
    }

    await this.bot.sendMessage(chatId, `Codex IPC error: ${response.error ?? "unknown error"}`);
    return false;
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
      "Photos and files are saved into the selected project. Voice messages are forwarded as text.",
      "When Codex replies with a local file path or markdown file link inside the selected project, I upload it back to Telegram."
    ]
      .filter(Boolean)
      .join("\n");

    const chatActions: InlineKeyboardButton[] = [{ callback_data: "unlink", text: t(lang, "unlink") }];
    if (state.selectedThreadId || this.activeCliRunsByChatId.has(chatId)) {
      chatActions.push({ callback_data: "interrupt", text: t(lang, "interrupt") });
    }

    const keyboard: InlineKeyboardButton[][] = [
      chatActions,
      [
        { callback_data: "projects:0", text: t(lang, "projects") },
        { callback_data: state.selectedProjectPath ? `threads:${this.getProjectKey(state.selectedProjectPath)}:0` : "projects:0", text: t(lang, "chats") }
      ],
      [
        { callback_data: "newchat", text: t(lang, "new.chat") },
        { callback_data: "newchat-cli", text: t(lang, "new.chat.cli") }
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
          [
            { callback_data: "desktop-model", text: t(lang, "desktop.model.name") },
            { callback_data: "desktop-reasoning", text: t(lang, "desktop.reasoning") }
          ],
          [{ callback_data: "profile", text: t(lang, "profile") }],
          [{ callback_data: "menu", text: t(lang, "back") }]
        ]
      }
    });
  }

  private async renderDesktopModelMenu(
    chatId: number, field: keyof DesktopModelOverrides, value?: string, messageId?: number, expectedThreadId?: string
  ): Promise<void> {
    const state = await this.store.getChatState(chatId);
    const lang = state.language;
    const threadId = state.selectedThreadId;
    const notice = (key: string) => this.bot.sendMessage(chatId, t(lang, key));
    if (expectedThreadId && expectedThreadId !== threadId) {
      await notice("desktop.model.stale");
      return;
    }
    const thread = threadId ? await this.sessions.getThread(threadId) : null;
    if (!threadId || thread?.transportKind !== "ipc") {
      await notice("desktop.model.select");
      return;
    }

    let overrides = state.desktopOverrides?.[threadId];
    const isModelMenu = field === "model";
    const models = isModelMenu ? await readDesktopModelOptions(this.config.codexHome) : [];
    if (value) {
      if (isModelMenu && expectedThreadId && value !== "default") {
        const matches = models.filter(model => model.token === value);
        if (matches.length !== 1) {
          await notice("desktop.model.changed_catalog");
          return;
        }
        value = matches[0].id;
      }
      const normalized = value.toLowerCase();
      const isDefault = normalized === "default";
      const thinking = DESKTOP_REASONING_LEVELS.find(level => level === normalized);
      if (!isDefault && (field === "model" ? !DESKTOP_MODEL_ID.test(value) : !thinking)) {
        await notice(field === "model" ? "desktop.model.invalid" : "desktop.reasoning.invalid");
        return;
      }
      const patch: DesktopModelOverrides = field === "model"
        ? { model: isDefault ? undefined : value }
        : { thinking: isDefault ? undefined : thinking };
      const updated = await this.store.setDesktopOverrides(chatId, threadId, patch);
      if (updated.selectedThreadId !== threadId) {
        await notice("desktop.model.stale");
        return;
      }
      overrides = updated.desktopOverrides[threadId];
    }
    const label = (level: DesktopReasoningLevel | "default") =>
      `${(overrides?.thinking ?? "default") === level ? "✓ " : ""}${level}`;
    const effortButton = (level: DesktopReasoningLevel | "default"): InlineKeyboardButton => ({
      text: label(level), callback_data: `reasoning:${threadId}:${level}`
    });
    const choices: InlineKeyboardButton[][] = isModelMenu ? [
      ...models.map(model => [
        { text: truncateLabel(`${model.id === overrides?.model ? "✓ " : ""}${model.label}`, 64), callback_data: `mdl:${threadId}:${model.token}` }
      ]),
      [{ text: `${overrides?.model ? "" : "✓ "}${t(lang, "desktop.model.inherit")}`, callback_data: `mdl:${threadId}:default` }]
    ] : [
      [effortButton("low"), effortButton("medium"), effortButton("high")],
      [effortButton("xhigh"), effortButton("max"), effortButton("default")]
    ];
    await this.sendOrEditMessage(chatId, [
      `${t(lang, isModelMenu ? "desktop.model.choose" : "desktop.reasoning.choose")}: ${thread.title}`,
      `${t(lang, "desktop.model.name")}: ${overrides?.model ?? t(lang, "desktop.model.inherit")}`,
      `${t(lang, "desktop.reasoning")}: ${overrides?.thinking ?? t(lang, "desktop.model.inherit")}`,
      "",
      t(lang, isModelMenu ? "desktop.model.help" : "desktop.reasoning.help"),
      ...(isModelMenu && !models.length ? [t(lang, "desktop.model.no_catalog")] : [])
    ].join("\n"), {
      messageId,
      reply_markup: { inline_keyboard: [
        ...choices,
        [{ callback_data: isModelMenu ? "desktop-reasoning" : "desktop-model", text: t(lang, isModelMenu ? "desktop.reasoning" : "desktop.model.name") }],
        [{ callback_data: "settings", text: t(lang, "back") }]
      ] }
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
    const projectPath = await this.resolveProjectPath(chatId, projectKey);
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
      rows.push([
        { callback_data: "newchat", text: t(lang, "new.chat") },
        { callback_data: "newchat-cli", text: t(lang, "new.chat.cli") }
      ]);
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
      { callback_data: "newchat-cli", text: t(lang, "new.chat.cli") },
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

  private async unlinkChat(chatId: number): Promise<void> {
    this.pendingVoiceReplies.delete(chatId);
    this.replyInputByChatId.delete(chatId);
    this.typingByChatId.get(chatId)?.stop();
    const activeCliRun = this.activeCliRunsByChatId.get(chatId);
    if (activeCliRun) {
      activeCliRun.run.interrupt();
      this.activeCliRunsByChatId.delete(chatId);
    }

    await this.stopTailer(chatId);
    const state = await this.store.clearSelection(chatId);
    await this.renderMainMenu(chatId, undefined, t(state.language, "unlink.done"));
  }

  private async restoreTailers(): Promise<void> {
    // Legacy username-only setups must authenticate a fresh private /start before receiving notifications.
    if (this.config.allowedTelegramUserId === null) return;
    const chatIds = await this.store.listChatIds();
    for (const chatId of chatIds) {
      if (chatId !== this.config.allowedTelegramUserId) continue;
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
    const configured = this.config.uploadsRelativeDir;
    const parts = configured.split(/[\\/]/).filter(Boolean);
    if (path.isAbsolute(configured) || parts.some(part => part === ".." || part.includes(":"))) {
      throw new Error("The upload folder must be inside the project.");
    }
    const projectRoot = await fs.realpath(projectPath);
    let uploadsDirectory = projectRoot;
    for (const part of parts) {
      const next = path.join(uploadsDirectory, part);
      await fs.mkdir(next).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
      uploadsDirectory = await fs.realpath(next);
      if (!isSameOrParentPath(projectRoot, uploadsDirectory)) throw new Error("The upload folder points outside the project.");
    }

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
    } else {
      throw new Error("Unsupported attachment type.");
    }

    const buffer = await this.downloadTelegramFile(fileId);
    const targetPath = path.join(uploadsDirectory, `${timestampForFileName()}-${fileName}`);
    await fs.writeFile(targetPath, buffer, { flag: "wx" });

    return {
      filePath: targetPath,
      kind,
      originalName: fileName
    };
  }

  private async downloadTelegramFile(fileId: string): Promise<Buffer> {
    return downloadTelegramFile(await this.bot.getFileLink(fileId));
  }

  private async selectProject(chatId: number, projectKey: string, messageId?: number): Promise<void> {
    const projectPath = await this.resolveProjectPath(chatId, projectKey);
    if (!projectPath) {
      await this.bot.sendMessage(chatId, "Project was not found. Refresh the list and try again.");
      return;
    }

    this.typingByChatId.get(chatId)?.stop();
    this.pendingVoiceReplies.delete(chatId);
    this.replyInputByChatId.delete(chatId);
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

    const typing = this.typingByChatId.get(chatId);
    if (typing && typing.threadId !== thread.id) typing.stop();
    const pending = this.pendingVoiceReplies.get(chatId);
    if (pending) this.setVoiceReplies(chatId, pending.filter(reply => reply.threadId === thread.id));
    if (this.replyInputByChatId.get(chatId)?.threadId !== thread.id) this.replyInputByChatId.delete(chatId);
    const state = await this.store.setSelectedThread(chatId, thread.id, thread.cwd);
    const lang = state.language;
    await this.stopTailer(chatId);
    await this.startTailer(chatId, thread);

    const latest = thread.lastAssistantMessage;
    const voice = latest && latest.phase !== "commentary"
      ? this.takeVoiceReply(chatId, thread.id, Date.parse(latest.timestamp), latest.turn) : undefined;
    const latestMessage = voice ? null : latest?.text || "No assistant messages yet in this chat.";
    const selectionText = [
      t(lang, "chat.selected", { title: thread.title }),
      thread.cwd ? `${t(lang, "project")}: ${thread.cwd}` : null,
      `${t(lang, "transport")}: ${describeTransport(thread, lang)}`,
      "",
      latestMessage ? t(lang, "chat.latest") : null,
      "",
      latestMessage
    ]
      .filter(Boolean)
      .join("\n");

    await this.sendLongMessage(chatId, selectionText);
    if (voice && latest && shouldMirrorMessage(state.notificationMode, latest)) {
      await this.sendAssistantMessage(chatId, latest.text, thread.cwd, voice);
    }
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
    const appToolsReady = await this.desktopChats.checkConnection(state.selectedThreadId)
      .then(() => true)
      .catch(() => false);

    const lines = [
      `Projects root: ${this.config.projectsRoot}`,
      `Codex home: ${this.config.codexHome}`,
      t(lang, hasCodexCliExecutable({ configuredPath: this.config.codexCliPath }) ? "status.cli.available" : "status.cli.missing"),
      `IPC pipe: ${this.config.codexIpcPipe}`,
      `IPC ready: ${ipcReady ? "yes" : "no"}`,
      `Desktop app tools ready: ${appToolsReady ? "yes" : "no"}`,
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

  private async sendAssistantMessage(chatId: number, text: string, projectPath: string | null, voice?: VoiceReply): Promise<void> {
    const quote = voice ? formatVoiceQuote(voice) : undefined;
    await this.sendLongMessage(chatId, (quote?.text ?? "") + text, quote?.entities);

    const attachments = await this.resolveOutgoingAttachments(text, projectPath);
    for (const attachment of attachments) {
      await this.sendOutgoingAttachment(chatId, attachment);
    }
  }

  private async mirrorAssistantMessage(chatId: number, message: AssistantMessage, projectPath: string | null, voice?: VoiceReply): Promise<void> {
    if (message.phase !== "commentary") {
      this.commentaryDraftsByChatId.delete(chatId);
      await this.sendAssistantMessage(chatId, message.text, projectPath, voice);
      return;
    }

    const input = this.replyInputByChatId.get(chatId);
    const draft = this.commentaryDraftsByChatId.get(chatId);
    const quote = voice ? formatVoiceQuote(voice, 2800) : undefined;
    const prefix = quote?.text ?? "";
    const nextParts = appendCommentaryParts(draft?.parts ?? [], message.text, 3500 - prefix.length);
    const nextText = prefix + nextParts.join("\n\n");

    if (draft) {
      try {
        await this.bot.editMessageText(nextText, {
          chat_id: chatId,
          message_id: draft.messageId,
          entities: quote?.entities
        });
        if (this.replyInputByChatId.get(chatId) === input) {
          this.commentaryDraftsByChatId.set(chatId, { messageId: draft.messageId, parts: nextParts });
        }
        return;
      } catch {
        // Fall back to a fresh message if Telegram rejected the edit.
      }
    }

    if (this.replyInputByChatId.get(chatId) !== input) return;
    const sent = await this.bot.sendMessage(chatId, nextText, { entities: quote?.entities });
    if (this.replyInputByChatId.get(chatId) === input) {
      this.commentaryDraftsByChatId.set(chatId, { messageId: sent.message_id, parts: nextParts });
    }
  }

  private async resolveOutgoingAttachments(text: string, projectPath: string | null): Promise<OutgoingTelegramAttachment[]> {
    if (!projectPath) {
      return [];
    }

    const result: OutgoingTelegramAttachment[] = [];
    const seen = new Set<string>();
    const projectRoot = await fs.realpath(projectPath).catch(() => null);
    if (!projectRoot) return [];

    for (const candidate of extractOutgoingFileCandidates(text)) {
      const filePath = normalizeLocalFileCandidate(candidate.filePath);
      if (!filePath || seen.has(normalizePath(filePath)) || !isSameOrParentPath(projectPath, filePath)) {
        continue;
      }

      let resolved: string;
      try {
        resolved = await fs.realpath(filePath);
        if (!isSameOrParentPath(projectRoot, resolved) || seen.has(normalizePath(resolved)) || !(await fs.stat(resolved)).isFile()) {
          continue;
        }
      } catch {
        continue;
      }

      seen.add(normalizePath(resolved));
      result.push({
        filePath: resolved,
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

  private async sendLongMessage(chatId: number, text: string, entities?: TelegramMessageEntity[]): Promise<void> {
    let cursor = 0;
    for (const part of splitText(text)) {
      if (!part) continue;
      if (!entities?.length) {
        await this.bot.sendMessage(chatId, part);
        continue;
      }
      const start = text.indexOf(part, cursor);
      cursor = start + part.length;
      const partEntities = entities.flatMap(entity => {
        const from = Math.max(entity.offset, start);
        const to = Math.min(entity.offset + entity.length, cursor);
        return from < to ? [{ ...entity, offset: from - start, length: to - from }] : [];
      });
      await this.bot.sendMessage(chatId, part, partEntities.length ? { entities: partEntities } : undefined);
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
          entities: options.entities,
          reply_markup: options.reply_markup
        });
        return;
      } catch {
        // Fall back to sending a fresh message.
      }
    }

    await this.bot.sendMessage(chatId, text, options);
  }

  private async startCliResume(chatId: number, thread: ThreadInfo, prompt: string, imagePaths: string[], voiceTranscript?: string): Promise<void> {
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
    const voice = voiceTranscript ? this.rememberVoiceReply(chatId, thread.id, state.language, voiceTranscript) : undefined;

    this.activeCliRunsByChatId.set(chatId, {
      run,
      threadId: thread.id
    });
    const typing = this.startTyping(chatId, thread.id);
    void run.completed.then(typing.stop, typing.stop);

    void this.watchCliRun(chatId, thread.id, run, voice);
    await this.startTailer(chatId, thread);
  }

  private async startNewChat(chatId: number, prompt: string, imagePaths: string[], voiceTranscript?: string): Promise<void> {
    if (this.creatingChats.has(chatId)) {
      await this.bot.sendMessage(chatId, "Чат уже создаётся в Codex Desktop. Дождитесь завершения.");
      return;
    }
    if (this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, "A local Codex CLI run is still active for this Telegram chat. Wait for it or press Interrupt.");
      return;
    }

    this.creatingChats.add(chatId);
    let typing: TypingState | undefined;
    let voice: VoiceReply | undefined;
    try {
      const state = await this.store.getChatState(chatId);
      if (!state.selectedProjectPath) {
        await this.bot.sendMessage(chatId, "Choose a project first. Then I can create a new chat there.");
        return;
      }
      typing = this.startTyping(chatId, null);
      voice = voiceTranscript ? this.rememberVoiceReply(chatId, null, state.language, voiceTranscript) : undefined;
      if (voice) voice.parentTurnId = `mcp-turn-telegram-${crypto.randomUUID()}`;
      const threadId = await this.desktopChats.createChat({
        cwd: state.selectedProjectPath, callerThreadId: state.selectedThreadId, prompt, images: imagePaths, profileId: state.profileId,
        ...(voice ? { callerTurnId: voice.parentTurnId } : {})
      });
      typing.threadId = threadId;
      if (voice) voice.threadId = threadId;
      await this.sessions.refresh();
      const thread = await this.waitForThread(threadId);
      if (!thread) {
        throw new Error(`Чат ${threadId} создан в Codex Desktop, но ещё не появился в списке бриджа. Обновите список; повторно создавать его не нужно.`);
      }

      await this.selectThread(chatId, thread.id);
    } catch (error) {
      typing?.stop();
      this.forgetVoiceReply(chatId, voice);
      throw error;
    } finally {
      this.creatingChats.delete(chatId);
    }
  }

  private async startNewCliChat(chatId: number, prompt: string, imagePaths: string[], voiceTranscript?: string): Promise<void> {
    if (this.creatingChats.has(chatId) || this.activeCliRunsByChatId.has(chatId)) {
      await this.bot.sendMessage(chatId, "Дождитесь создания чата или завершения активного CLI-запуска.");
      return;
    }
    this.creatingChats.add(chatId);
    try {
      const state = await this.store.getChatState(chatId);
      if (!state.selectedProjectPath) {
        await this.bot.sendMessage(chatId, "Сначала выберите проект.");
        return;
      }
      const run = this.cliBridge.createSession({ cwd: state.selectedProjectPath, images: imagePaths, profileId: state.profileId, prompt });
      const voice = voiceTranscript ? this.rememberVoiceReply(chatId, null, state.language, voiceTranscript) : undefined;
      this.activeCliRunsByChatId.set(chatId, { run, threadId: null });
      const typing = this.startTyping(chatId, null);
      void run.completed.then(typing.stop, typing.stop);
      try {
        const threadId = await run.threadStarted;
        if (!threadId) throw new Error("Codex CLI did not report a thread id for the new chat.");
        typing.threadId = threadId;
        if (voice) voice.threadId = threadId;
        const activeRun = this.activeCliRunsByChatId.get(chatId);
        if (activeRun) activeRun.threadId = threadId;
        await this.sessions.refresh();
        const thread = await this.waitForThread(threadId);
        if (!thread) throw new Error(`CLI-чат ${threadId} создан, но ещё не появился в списке. Обновите список.`);
        await this.selectThread(chatId, thread.id);
        void this.watchCliRun(chatId, thread.id, run, voice);
      } catch (error) {
        typing.stop();
        this.forgetVoiceReply(chatId, voice);
        void this.watchCliRun(chatId, this.activeCliRunsByChatId.get(chatId)?.threadId ?? "", run);
        throw error;
      }
    } finally {
      this.creatingChats.delete(chatId);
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

    const typing = this.typingByChatId.get(chatId);
    const lastTurn = thread.lastTurnStart ?? null;
    if (thread.lastTurnEnd) {
      const endedTurn = lastTurn && lastTurn.startedAt <= thread.lastTurnEnd.completedAt ? lastTurn : null;
      this.finishTypingForTurn(chatId, thread.id, thread.lastTurnEnd, endedTurn);
    }
    if (thread.lastAssistantMessage?.phase === "final") {
      this.finishTypingForFinal(chatId, thread.id, thread.lastAssistantMessage);
    }
    const initialTurn = lastTurn && (!thread.lastTurnEnd || lastTurn.startedAt > thread.lastTurnEnd.completedAt) ? lastTurn : null;
    const tailer = new SessionFileTailer({
      filePath: thread.sessionFilePath,
      initialTurn,
      onTurnStart: () => { this.commentaryDraftsByChatId.delete(chatId); },
      onTurnEnd: (turnEnd, turn) => {
        this.commentaryDraftsByChatId.delete(chatId);
        this.finishTypingForTurn(chatId, thread.id, turnEnd, turn);
        this.takeVoiceReply(chatId, thread.id, turnEnd.completedAt, turn);
        const input = this.replyInputByChatId.get(chatId);
        if (input?.threadId === thread.id && sameSessionTurn(input.continuedTurn, turn)) {
          this.forgetVoiceReply(chatId, input.voice);
          this.replyInputByChatId.delete(chatId);
        }
      },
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
        if (message.phase === "final") this.finishTypingForFinal(chatId, thread.id, message);

        const timestamp = Date.parse(message.timestamp);
        const input = this.replyInputByChatId.get(chatId);
        const continued = input?.threadId === thread.id && timestamp >= input.startedAt &&
          sameSessionTurn(input.continuedTurn, message.turn);
        const exactVoice = this.findVoiceReply(chatId, thread.id, timestamp, message.turn);
        const voice = continued ? input.voice : exactVoice;
        if (message.phase !== "commentary") {
          this.forgetVoiceReply(chatId, voice);
          if (continued) this.replyInputByChatId.delete(chatId);
        }
        if (!shouldMirrorMessage(activeState.notificationMode, message)) {
          return;
        }

        await this.mirrorAssistantMessage(chatId, message, thread.cwd || activeState.selectedProjectPath, voice);
      },
      pollIntervalMs: this.config.pollIntervalMs
    });

    await tailer.start(typing?.threadId === thread.id ? thread.sessionFileSize : undefined);
    this.tailersByChatId.set(chatId, tailer);
  }

  private rememberVoiceReply(chatId: number, threadId: string | null, language: LanguageCode, transcript: string): VoiceReply {
    const reply: VoiceReply = { transcript, language, threadId, startedAt: Date.now() };
    this.setVoiceReplies(chatId, [...(this.pendingVoiceReplies.get(chatId) ?? []), reply].slice(-32));
    return reply;
  }

  private setVoiceReplies(chatId: number, replies: VoiceReply[]): void {
    if (replies.length) this.pendingVoiceReplies.set(chatId, replies);
    else this.pendingVoiceReplies.delete(chatId);
  }

  private forgetVoiceReply(chatId: number, reply?: VoiceReply): void {
    const pending = this.pendingVoiceReplies.get(chatId);
    if (reply && pending) this.setVoiceReplies(chatId, pending.filter(candidate => candidate !== reply));
  }

  private findVoiceReply(chatId: number, threadId: string, timestamp: number, turn?: SessionTurnStart | null): VoiceReply | undefined {
    return this.pendingVoiceReplies.get(chatId)?.find(candidate => {
      if (candidate.threadId !== threadId) return false;
      if (candidate.parentTurnId) return candidate.parentTurnId === turn?.parentTurnId;
      return !turn?.parentTurnId && timestamp >= candidate.startedAt &&
        (!turn || turn.startedAt >= candidate.startedAt);
    });
  }

  private takeVoiceReply(chatId: number, threadId: string, timestamp: number, turn?: SessionTurnStart | null): VoiceReply | undefined {
    const reply = this.findVoiceReply(chatId, threadId, timestamp, turn);
    this.forgetVoiceReply(chatId, reply);
    return reply;
  }

  private startTyping(chatId: number, threadId: string | null): TypingState {
    this.typingByChatId.get(chatId)?.stop();
    const controller = new AbortController();
    let sending = false;
    const state: TypingState = {
      threadId,
      startedAt: Date.now(),
      continuedTurn: threadId ? this.tailersByChatId.get(chatId)?.activeTurn ?? null : null,
      stop: () => {
        clearInterval(timer);
        controller.abort();
        if (this.typingByChatId.get(chatId) === state) this.typingByChatId.delete(chatId);
      }
    };
    const refresh = async () => {
      if (controller.signal.aborted || sending) return;
      // Bound orphaned indicators if Codex exits without recording a terminal event.
      if (Date.now() - state.startedAt > 30 * 60_000) {
        state.stop();
        return;
      }
      sending = true;
      try {
        await this.bot.sendTyping(chatId, controller.signal);
      } catch {
        // A cosmetic Telegram action must not affect prompt delivery.
      } finally {
        sending = false;
      }
    };
    const timer = setInterval(() => void refresh(), 4_000);
    timer.unref();
    this.typingByChatId.set(chatId, state);
    void refresh();
    return state;
  }

  private finishTypingForFinal(chatId: number, threadId: string, message: AssistantMessage): void {
    this.finishTypingForTurn(chatId, threadId, { completedAt: Date.parse(message.timestamp), startedAt: null }, message.turn);
  }

  private finishTypingForTurn(chatId: number, threadId: string, end: SessionTurnEnd, turn?: SessionTurnStart | null): void {
    const typing = this.typingByChatId.get(chatId);
    if (!typing || typing.threadId !== threadId || !Number.isFinite(end.completedAt) || end.completedAt < typing.startedAt) return;
    if (!sameSessionTurn(typing.continuedTurn, turn)) {
      // Completion events use whole seconds. An older unrelated turn must not stop a newer indicator.
      const earliest = end.startedAt === null ? typing.startedAt : Math.floor(typing.startedAt / 1000) * 1000;
      const startedAt = end.startedAt ?? turn?.startedAt;
      if (startedAt !== undefined && startedAt < earliest) return;
    }
    typing.stop();
  }

  private async stopTailer(chatId: number): Promise<void> {
    const tailer = this.tailersByChatId.get(chatId);
    if (!tailer) {
      this.commentaryDraftsByChatId.delete(chatId);
      return;
    }

    tailer.stop();
    this.tailersByChatId.delete(chatId);
    this.commentaryDraftsByChatId.delete(chatId);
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

  private async watchCliRun(chatId: number, threadId: string, run: CodexCliRun, voice?: VoiceReply): Promise<void> {
    try {
      const result = await run.completed;
      await this.sessions.refresh();

      const activeRun = this.activeCliRunsByChatId.get(chatId);
      if (activeRun && activeRun.threadId === threadId) {
        this.activeCliRunsByChatId.delete(chatId);
      }

      if (result.interrupted) {
        this.forgetVoiceReply(chatId, voice);
        return;
      }

      if (result.exitCode !== 0) {
        this.forgetVoiceReply(chatId, voice);
        const detail = result.errorText || `Codex CLI exited with code ${result.exitCode}.`;
        await this.bot.sendMessage(chatId, `Codex CLI error: ${detail}`);
      }
    } catch (error) {
      this.forgetVoiceReply(chatId, voice);
      this.activeCliRunsByChatId.delete(chatId);
      await this.bot.sendMessage(chatId, `Codex CLI failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async resolveProjectPath(chatId: number, projectKey: string): Promise<string | null> {
    const cachedPath = this.pathByProjectKey.get(projectKey);
    if (cachedPath) return cachedPath;

    const state = await this.store.getChatState(chatId);
    if (state.selectedProjectPath && this.getProjectKey(state.selectedProjectPath) === projectKey) {
      return state.selectedProjectPath;
    }

    // Project keys in Telegram messages outlive this process's in-memory index.
    for (const project of await this.sessions.listProjects(this.config.projectsRoot)) {
      this.getProjectKey(project.path);
    }
    return this.pathByProjectKey.get(projectKey) ?? null;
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

    const matchesUserId = this.config.allowedTelegramUserId !== null && from.id === this.config.allowedTelegramUserId;
    const matchesUsername = Boolean(
      from.username &&
        this.config.allowedTelegramUsername &&
        from.username.toLowerCase() === this.config.allowedTelegramUsername.toLowerCase()
    );

    if (this.config.allowedTelegramUserId !== null && this.config.allowedTelegramUsername) {
      return matchesUserId && matchesUsername;
    }

    if (matchesUserId) {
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

    return matchesUsername;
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

export function buildTelegramCommands(): Array<{ command: string; description: string }> {
  return [
    { command: "unlink", description: "Unlink the selected Codex chat" },
    { command: "start", description: "Open the main menu" },
    { command: "projects", description: "Show local projects" },
    { command: "chats", description: "Show chats for the selected project" },
    { command: "last", description: "Show the last assistant reply" },
    { command: "status", description: "Show bridge status" },
    { command: "where", description: "Show the current project and chat" },
    { command: "usage", description: "Show local Codex usage windows" },
    { command: "refresh", description: "Refresh projects and chats" },
    { command: "codex_status", description: "Show Codex Desktop status" },
    { command: "codex_start", description: "Start Codex Desktop" },
    { command: "codex_stop", description: "Stop Codex Desktop" },
    { command: "interrupt", description: "Interrupt the current Codex response" },
    { command: "model", description: "Set the model for this Codex Desktop chat" },
    { command: "reasoning", description: "Set reasoning for this Codex Desktop chat" },
    { command: "search", description: "Search local projects and chats" },
    { command: "new", description: "Create a new chat in the selected project" }
  ];
}

function formatCodexDesktopStatus(prefix: string, status: {
  installed: boolean;
  installLocation: string | null;
  packageFamilyName: string | null;
  running: boolean;
  uiProcessCount: number;
  appServerProcessCount: number;
}): string {
  return [
    prefix,
    `Installed: ${status.installed ? "yes" : "no"}`,
    `Running: ${status.running ? "yes" : "no"}`,
    `UI processes: ${status.uiProcessCount}`,
    `App server processes: ${status.appServerProcessCount}`,
    `Package: ${status.packageFamilyName ?? "unknown"}`,
    `Install location: ${status.installLocation ?? "unknown"}`
  ].join("\n");
}

function formatVoiceQuote(reply: VoiceReply, maxTranscriptLength = Infinity): { text: string; entities: TelegramMessageEntity[] } {
  const label = reply.language === "ru" ? "Вы сказали:" : "You said:";
  const transcript = reply.transcript.length > maxTranscriptLength
    ? reply.transcript.slice(0, safeTextBreak(reply.transcript, maxTranscriptLength - 1)).trimEnd() + "…"
    : reply.transcript;
  return {
    text: `${label} ${transcript}\n\n`,
    entities: [
      { type: "bold", offset: 0, length: label.length },
      { type: "italic", offset: label.length + 1, length: transcript.length }
    ]
  };
}

function sameSessionTurn(first?: SessionTurnStart | null, second?: SessionTurnStart | null): boolean {
  return !!first && !!second && first.startedAt === second.startedAt && first.parentTurnId === second.parentTurnId;
}

function buildAttachmentPrompt(
  filePath: string,
  kind: SavedTelegramAttachment["kind"],
  originalName: string,
  caption: string | null
): string {
  const instruction =
    kind === "photo"
      ? "Use the local image and describe what you see or apply the user's request to it."
      : "Open the local file directly from disk and use it for the requested task.";

  const lines = [
    caption ? `User note: ${caption}` : "Please inspect the Telegram attachment.",
    `Local file: ${filePath}`,
    `Original file name: ${originalName}`,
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

function safeTextBreak(text: string, index: number): number {
  const preceding = text.charCodeAt(index - 1);
  return preceding >= 0xd800 && preceding <= 0xdbff ? index - 1 : index;
}

function appendCommentaryParts(existingParts: string[], nextPart: string, maxLength = 3500): string[] {
  const normalizedNextPart = nextPart.trim();
  if (!normalizedNextPart) {
    return existingParts;
  }

  const parts = [...existingParts, normalizedNextPart];
  while (parts.length > 1 && parts.join("\n\n").length > maxLength) {
    parts.shift();
  }

  if (parts.join("\n\n").length <= maxLength) {
    return parts;
  }

  return [normalizedNextPart.slice(-maxLength).replace(/^[\uDC00-\uDFFF]/, "").trim()];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
    return "Codex Desktop";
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
      splitIndex = safeTextBreak(remaining, maxLength);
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
