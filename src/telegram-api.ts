import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";

export interface TelegramUser {
  first_name?: string;
  id: number;
  is_bot?: boolean;
  language_code?: string;
  username?: string;
}

export type User = TelegramUser;

export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramDocument {
  file_id: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_size?: number;
  height: number;
  width: number;
}

export interface TelegramVoice {
  duration?: number;
  file_id: string;
  file_size?: number;
  mime_type?: string;
}

export interface Message {
  caption?: string;
  chat: TelegramChat;
  document?: TelegramDocument;
  from?: TelegramUser;
  message_id: number;
  photo?: TelegramPhotoSize[];
  quote?: { text: string };
  reply_to_message?: Omit<Message, "quote" | "reply_to_message">;
  text?: string;
  voice?: TelegramVoice;
}

export interface CallbackQuery {
  data?: string;
  from: TelegramUser;
  id: string;
  message?: Message;
}

export interface InlineKeyboardButton {
  callback_data?: string;
  text: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export type InlineKeyboardMarkup = TelegramInlineKeyboardMarkup;

export interface TelegramMessageEntity {
  type: "bold" | "italic";
  offset: number;
  length: number;
}

export interface SendMessageOptions {
  reply_markup?: TelegramInlineKeyboardMarkup;
  entities?: TelegramMessageEntity[];
}

export interface SendMediaOptions {
  caption?: string;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

interface AnswerCallbackQueryOptions {
  text?: string;
}

interface BotCommand {
  command: string;
  description: string;
}

interface EditMessageTextOptions {
  chat_id: number;
  message_id: number;
  reply_markup?: TelegramInlineKeyboardMarkup;
  entities?: TelegramMessageEntity[];
}

interface GetFileResult {
  file_path?: string;
}

interface TelegramApiResponse<T> {
  description?: string;
  parameters?: { retry_after?: number };
  ok: boolean;
  result: T;
}

export class TelegramHttpError extends Error {
  constructor(method: string, readonly status: number, readonly retryAfterSeconds?: number) {
    super(`Telegram API ${method} failed with HTTP ${status}.`);
  }
}

const retryableTelegramTransportCodes = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"
]);

function isTemporaryTelegramTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  if (!(error instanceof TypeError)) return false;
  const cause = error.cause;
  if (typeof cause === "object" && cause !== null && "code" in cause &&
      typeof cause.code === "string" && retryableTelegramTransportCodes.has(cause.code)) return true;
  return error.message === "fetch failed";
}

function isTemporaryTelegramError(error: unknown): boolean {
  if (error instanceof TelegramHttpError) return error.status === 429 || (error.status >= 500 && error.status <= 599);
  return isTemporaryTelegramTransportError(error);
}

async function throwHttpError(method: string, response: Response): Promise<never> {
  let retryAfter: number | undefined;
  if (response.status === 429 && ["deleteWebhook", "getFile", "downloadFile"].includes(method)) {
    const json = await response.json().catch(() => null) as TelegramApiResponse<unknown> | null;
    const seconds = json?.parameters?.retry_after ?? Number(response.headers.get("retry-after"));
    if (Number.isSafeInteger(seconds) && seconds > 0) retryAfter = seconds;
  } else {
    await response.body?.cancel().catch(() => {});
  }
  throw new TelegramHttpError(method, response.status, retryAfter);
}

// Retry only the read (including its response body), never an update handler or an outgoing send.
async function readTelegramFile<T>(
  method: "getFile" | "downloadFile", read: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read(AbortSignal.timeout(method === "getFile" ? 12_000 : 90_000));
    } catch (error) {
      if (!isTemporaryTelegramError(error) || attempt >= 3) throw error;
      const retryAfter = error instanceof TelegramHttpError ? error.retryAfterSeconds : undefined;
      if (retryAfter && retryAfter > 30) throw error;
      const waitMs = Math.max(attempt * 500, (retryAfter ?? 0) * 1000);
      const reason = error instanceof TelegramHttpError ? `HTTP ${error.status}` : "temporary network error";
      process.stderr.write(`[telegram file] ${method}: ${reason}; retrying ${attempt + 1}/3 in ${waitMs} ms.\n`);
      await delay(waitMs);
    }
  }
}

export function downloadTelegramFile(link: string): Promise<Buffer> {
  return readTelegramFile("downloadFile", async signal => {
    const response = await fetch(link, { signal });
    if (!response.ok) return throwHttpError("downloadFile", response);
    return Buffer.from(await response.arrayBuffer());
  });
}

export async function startTelegramPolling(
  bot: {
    deleteWebHook(signal?: AbortSignal): Promise<unknown>;
    setMyCommands(commands: BotCommand[], signal?: AbortSignal): Promise<unknown>;
    startPolling(): Promise<void>;
  },
  commands: BotCommand[],
  { wait = delay, log = (message: string) => process.stderr.write(`[telegram startup] ${message}\n`) }:
    { wait?: (ms: number) => Promise<void>; log?: (message: string) => void } = {}
): Promise<void> {
  let backoff = 2000;
  for (;;) {
    try {
      await bot.deleteWebHook(AbortSignal.timeout(12_000));
      break;
    } catch (error) {
      const status = error instanceof TelegramHttpError ? error.status : null;
      if (!isTemporaryTelegramError(error)) throw error;
      const retryAfter = error instanceof TelegramHttpError ? error.retryAfterSeconds : undefined;
      const waitMs = Math.min(2_147_000_000, Math.max(backoff, (retryAfter ?? 0) * 1000));
      log(`deleteWebhook: ${status === null ? "temporary network error" : `HTTP ${status}`}; retrying in ${waitMs} ms.`);
      await wait(waitMs);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
  try {
    await bot.setMyCommands(commands, AbortSignal.timeout(12_000));
  } catch {
    log("setMyCommands failed; receiving messages without refreshing the command menu.");
  }
  await bot.startPolling();
}

interface TelegramUpdate {
  callback_query?: CallbackQuery;
  message?: Message;
  update_id: number;
}

interface TelegramBotOptions {
  polling?: boolean;
}

type PollingErrorListener = (error: unknown) => void;
type CallbackQueryListener = (query: CallbackQuery) => void;
type MessageListener = (message: Message) => void;
type TelegramEventName = "callback_query" | "message" | "polling_error" | "webhook_error";
type TextListener = (message: Message, match: RegExpExecArray | null) => void;

interface RegisteredTextListener {
  listener: TextListener;
  regex: RegExp;
}

export default class TelegramBot {
  private readonly apiBaseUrl: string;
  private readonly emitter = new EventEmitter();
  private readonly fileBaseUrl: string;
  private offset = 0;
  private readonly textListeners: RegisteredTextListener[] = [];
  private pollingAbortController: AbortController | null = null;
  private pollingStarted = false;

  constructor(token: string, options: TelegramBotOptions = {}) {
    this.apiBaseUrl = `https://api.telegram.org/bot${token}`;
    this.fileBaseUrl = `https://api.telegram.org/file/bot${token}`;

    if (options.polling) {
      void this.startPolling();
    }
  }

  on(event: "message", listener: MessageListener): void;
  on(event: "callback_query", listener: CallbackQueryListener): void;
  on(event: "polling_error" | "webhook_error", listener: PollingErrorListener): void;
  on(event: TelegramEventName, listener: CallbackQueryListener | MessageListener | PollingErrorListener): void {
    this.emitter.on(event, listener);
  }

  onText(regex: RegExp, listener: TextListener): void {
    this.textListeners.push({
      listener,
      regex
    });
  }

  async answerCallbackQuery(callbackQueryId: string, options: AnswerCallbackQueryOptions = {}): Promise<boolean> {
    await this.callApi("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text: options.text
    });

    return true;
  }

  async deleteWebHook(signal?: AbortSignal): Promise<boolean> {
    await this.callApi("deleteWebhook", undefined, signal);
    return true;
  }

  async setMyCommands(commands: BotCommand[], signal?: AbortSignal): Promise<boolean> {
    await this.callApi("setMyCommands", {
      commands
    }, signal);

    return true;
  }

  async editMessageText(text: string, options: EditMessageTextOptions): Promise<boolean> {
    await this.callApi("editMessageText", {
      chat_id: options.chat_id,
      message_id: options.message_id,
      reply_markup: options.reply_markup,
      entities: options.entities,
      text
    });

    return true;
  }

  async getFileLink(fileId: string): Promise<string> {
    const file = await readTelegramFile("getFile", signal =>
      this.callApi<GetFileResult>("getFile", { file_id: fileId }, signal));

    if (!file.file_path) {
      throw new Error("Telegram did not return file_path for the requested file.");
    }

    return `${this.fileBaseUrl}/${file.file_path}`;
  }

  async sendTyping(chatId: number, signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(3_500);
    await this.callApi("sendChatAction", { chat_id: chatId, action: "typing" },
      signal ? AbortSignal.any([signal, timeout]) : timeout);
  }

  async sendMessage(chatId: number, text: string, options: SendMessageOptions = {}): Promise<Message> {
    return this.callApi<Message>("sendMessage", {
      chat_id: chatId,
      reply_markup: options.reply_markup,
      entities: options.entities,
      text
    });
  }

  async sendDocument(chatId: number, filePath: string, options: SendMediaOptions = {}): Promise<Message> {
    return this.callMultipart<Message>(
      "sendDocument",
      {
        caption: options.caption,
        chat_id: chatId,
        reply_markup: options.reply_markup
      },
      {
        fieldName: "document",
        filePath,
        mimeType: "application/octet-stream"
      }
    );
  }

  async sendPhoto(chatId: number, filePath: string, options: SendMediaOptions = {}): Promise<Message> {
    return this.callMultipart<Message>(
      "sendPhoto",
      {
        caption: options.caption,
        chat_id: chatId,
        reply_markup: options.reply_markup
      },
      {
        fieldName: "photo",
        filePath,
        mimeType: mimeTypeForPhotoPath(filePath)
      }
    );
  }

  async sendVoice(chatId: number, filePath: string, options: SendMediaOptions = {}): Promise<Message> {
    return this.callMultipart<Message>(
      "sendVoice",
      {
        caption: options.caption,
        chat_id: chatId,
        reply_markup: options.reply_markup
      },
      {
        fieldName: "voice",
        filePath,
        mimeType: "audio/ogg"
      }
    );
  }

  async startPolling(): Promise<void> {
    if (this.pollingStarted) {
      return;
    }

    this.pollingStarted = true;
    this.pollingAbortController = new AbortController();
    void this.pollLoop(this.pollingAbortController);
  }

  private async callApi<T = true>(method: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.apiBaseUrl}/${method}`, {
      body: payload ? JSON.stringify(payload) : undefined,
      headers: {
        "content-type": "application/json"
      },
      method: "POST",
      signal
    });

    if (!response.ok) return throwHttpError(method, response);

    const result = (await response.json()) as TelegramApiResponse<T>;
    if (!result.ok) {
      throw new Error(result.description ? `Telegram API ${method}: ${result.description}` : `Telegram API ${method} failed.`);
    }

    return result.result;
  }

  private async callMultipart<T = true>(
    method: string,
    fields: Record<string, unknown>,
    file: { fieldName: string; filePath: string; mimeType: string },
    signal?: AbortSignal
  ): Promise<T> {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) {
        continue;
      }

      form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }

    const buffer = await fs.readFile(file.filePath);
    const blob = new Blob([new Uint8Array(buffer)], { type: file.mimeType });
    form.append(file.fieldName, blob, path.basename(file.filePath));

    const response = await fetch(`${this.apiBaseUrl}/${method}`, {
      body: form,
      method: "POST",
      signal
    });

    if (!response.ok) {
      throw new Error(`Telegram API ${method} failed with HTTP ${response.status}.`);
    }

    const result = (await response.json()) as TelegramApiResponse<T>;
    if (!result.ok) {
      throw new Error(result.description ? `Telegram API ${method}: ${result.description}` : `Telegram API ${method} failed.`);
    }

    return result.result;
  }

  private async dispatchCallbackQuery(query: CallbackQuery): Promise<void> {
    if (query.message?.chat.type !== "private") return;
    this.emitter.emit("callback_query", query);
  }

  private async dispatchMessage(message: Message): Promise<void> {
    if (message.chat.type !== "private") return;
    this.emitter.emit("message", message);

    if (!message.text) {
      return;
    }

    for (const entry of this.textListeners) {
      entry.regex.lastIndex = 0;
      const match = entry.regex.exec(message.text);
      if (!match) {
        continue;
      }

      entry.listener(message, match);
    }
  }

  private async pollLoop(controller: AbortController): Promise<void> {
    while (!controller.signal.aborted) {
      try {
        const updates = await this.callApi<TelegramUpdate[]>(
          "getUpdates",
          {
            allowed_updates: ["message", "callback_query"],
            offset: this.offset,
            timeout: 30
          },
          controller.signal
        );

        for (const update of updates) {
          this.offset = Math.max(this.offset, update.update_id + 1);

          if (update.message) {
            await this.dispatchMessage(update.message);
          }

          if (update.callback_query) {
            await this.dispatchCallbackQuery(update.callback_query);
          }
        }
      } catch (error) {
        if (controller.signal.aborted) {
          break;
        }

        this.emitter.emit("polling_error", error);
        await delay(2000);
      }
    }
  }
}

export namespace TelegramBot {
  export type InlineKeyboardMarkup = TelegramInlineKeyboardMarkup;
  export type User = TelegramUser;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function mimeTypeForPhotoPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    default:
      return "application/octet-stream";
  }
}
