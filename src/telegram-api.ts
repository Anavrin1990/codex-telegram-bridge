import { EventEmitter } from "node:events";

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
  file_name?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_size?: number;
  height: number;
  width: number;
}

export interface Message {
  caption?: string;
  chat: TelegramChat;
  document?: TelegramDocument;
  from?: TelegramUser;
  message_id: number;
  photo?: TelegramPhotoSize[];
  text?: string;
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

export interface SendMessageOptions {
  reply_markup?: TelegramInlineKeyboardMarkup;
}

interface AnswerCallbackQueryOptions {
  text?: string;
}

interface EditMessageTextOptions {
  chat_id: number;
  message_id: number;
  reply_markup?: TelegramInlineKeyboardMarkup;
}

interface GetFileResult {
  file_path?: string;
}

interface TelegramApiResponse<T> {
  description?: string;
  ok: boolean;
  result: T;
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

  async deleteWebHook(): Promise<boolean> {
    await this.callApi("deleteWebhook");
    return true;
  }

  async editMessageText(text: string, options: EditMessageTextOptions): Promise<boolean> {
    await this.callApi("editMessageText", {
      chat_id: options.chat_id,
      message_id: options.message_id,
      reply_markup: options.reply_markup,
      text
    });

    return true;
  }

  async getFileLink(fileId: string): Promise<string> {
    const file = await this.callApi<GetFileResult>("getFile", {
      file_id: fileId
    });

    if (!file.file_path) {
      throw new Error("Telegram did not return file_path for the requested file.");
    }

    return `${this.fileBaseUrl}/${file.file_path}`;
  }

  async sendMessage(chatId: number, text: string, options: SendMessageOptions = {}): Promise<Message> {
    return this.callApi<Message>("sendMessage", {
      chat_id: chatId,
      reply_markup: options.reply_markup,
      text
    });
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
    this.emitter.emit("callback_query", query);
  }

  private async dispatchMessage(message: Message): Promise<void> {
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
