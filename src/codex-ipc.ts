import crypto from "node:crypto";
import net from "node:net";

interface IpcBroadcastFrame {
  method: string;
  params: Record<string, unknown>;
  sourceClientId: string;
  type: "broadcast";
  version?: number;
}

interface IpcClientDiscoveryRequestFrame {
  request: IpcRequestFrame;
  requestId: string;
  type: "client-discovery-request";
}

interface IpcClientDiscoveryResponseFrame {
  requestId: string;
  response: {
    canHandle: boolean;
  };
  type: "client-discovery-response";
}

interface IpcRequestFrame {
  method: string;
  params: Record<string, unknown>;
  requestId: string;
  sourceClientId: string;
  targetClientId?: string;
  type: "request";
  version?: number;
}

interface IpcResponseFrame {
  error?: string;
  handledByClientId?: string;
  method?: string;
  requestId: string;
  result?: Record<string, unknown>;
  resultType: "error" | "success";
  type: "response";
}

type IpcFrame =
  | IpcBroadcastFrame
  | IpcClientDiscoveryRequestFrame
  | IpcClientDiscoveryResponseFrame
  | IpcRequestFrame
  | IpcResponseFrame;

interface PendingRequest {
  reject: (error: Error) => void;
  resolve: (response: IpcResponseFrame) => void;
  timer: NodeJS.Timeout;
}

const UNINITIALIZED_CLIENT_ID = "unknown-client";

const METHOD_VERSIONS: Record<string, number> = {
  "thread-owner-discovery": 1,
  "thread-follower-interrupt-turn": 4,
  "thread-follower-start-turn": 2
};

function getMethodVersion(method: string): number {
  return METHOD_VERSIONS[method] ?? 0;
}

function encodeFrame(frame: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(frame), "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

export class CodexIpcClient {
  private anyBroadcastHandlers = new Set<(frame: IpcBroadcastFrame) => void | Promise<void>>();
  private clientId = UNINITIALIZED_CLIENT_ID;
  private readonly clientType: string;
  private connectPromise: Promise<void> | null = null;
  private autoReconnectAttemptCount = 0;
  private readonly maxAutoReconnectAttempts: number;
  private readonly pipeName: string;
  private pendingResponses = new Map<string, PendingRequest>();
  private readBuffer = Buffer.alloc(0);
  private readonly reconnectDelayMs: number;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private readonly requestTimeoutMs = 30000;
  private readonly scheduleTimeout: (callback: () => void, delay: number) => NodeJS.Timeout;
  private socket: net.Socket | null = null;

  constructor(
    pipeName: string,
    clientType = "telegram-bridge",
    options: {
      maxAutoReconnectAttempts?: number;
      reconnectDelayMs?: number;
      scheduleTimeout?: (callback: () => void, delay: number) => NodeJS.Timeout;
    } = {}
  ) {
    this.pipeName = pipeName;
    this.clientType = clientType;
    this.maxAutoReconnectAttempts = options.maxAutoReconnectAttempts ?? 3;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2000;
    this.scheduleTimeout = options.scheduleTimeout ?? ((callback, delay) => setTimeout(callback, delay));
  }

  addAnyBroadcastHandler(handler: (frame: IpcBroadcastFrame) => void | Promise<void>): () => void {
    this.anyBroadcastHandlers.add(handler);
    return () => this.anyBroadcastHandlers.delete(handler);
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed && this.clientId !== UNINITIALIZED_CLIENT_ID) {
      return;
    }

    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise<void>((resolve, reject) => {
      const socket = net.connect(this.pipeName);

      socket.once("error", (error) => {
        this.connectPromise = null;
        reject(error);
      });

      socket.once("connect", async () => {
        try {
          this.attachSocket(socket);
          await this.sendRequest("initialize", { clientType: this.clientType });
          this.autoReconnectAttemptCount = 0;
          this.connectPromise = null;
          resolve();
        } catch (error) {
          this.connectPromise = null;
          socket.destroy();
          reject(error);
        }
      });
    });

    return this.connectPromise;
  }

  async interruptTurn(conversationId: string): Promise<void> {
    await this.ensureReady();
    const response = await this.sendRequest("thread-follower-interrupt-turn", { conversationId, mode: "user-stop" });
    if (response.resultType !== "success") {
      throw new Error(response.error || "Codex IPC interrupt failed.");
    }
  }

  async sendUserMessage(conversationId: string, cwd: string, text: string, images: string[] = []): Promise<IpcResponseFrame> {
    await this.ensureReady();
    return this.sendRequest("thread-follower-start-turn", {
      conversationId,
      turnStart: {
        request: {
          threadId: conversationId,
          cwd,
          clientUserMessageId: crypto.randomUUID(),
          input: [
            { text, text_elements: [], type: "text" },
            ...images.map((imagePath) => ({ type: "localImage", path: imagePath }))
          ]
        },
        context: { inheritThreadSettings: true }
      }
    });
  }

  async discoverThreadOwner(conversationId: string): Promise<string | null> {
    await this.ensureReady();
    const response = await this.sendRequest("thread-owner-discovery", { hostId: "local", conversationId });
    if (response.resultType === "success") return response.handledByClientId ?? null;
    if (response.error?.includes("no-client-found")) return null;
    throw new Error(response.error || "Codex IPC owner discovery failed.");
  }

  private async ensureReady(): Promise<void> {
    if (!this.socket || this.socket.destroyed || this.clientId === UNINITIALIZED_CLIENT_ID) {
      await this.connect();
    }
  }

  private attachSocket(socket: net.Socket): void {
    if (this.socket && this.socket !== socket) {
      this.socket.destroy();
    }

    this.socket = socket;
    this.clientId = UNINITIALIZED_CLIENT_ID;
    this.readBuffer = Buffer.alloc(0);

    socket.on("data", (chunk) => this.handleData(chunk));
    socket.on("close", () => this.handleSocketClosed());
    socket.on("error", () => this.handleSocketClosed());
  }

  private handleData(chunk: Buffer | string): void {
    const chunkBuffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk);
    this.readBuffer = Buffer.concat([this.readBuffer, chunkBuffer]);

    while (this.readBuffer.length >= 4) {
      const payloadLength = this.readBuffer.readUInt32LE(0);
      if (this.readBuffer.length < payloadLength + 4) {
        return;
      }

      const payload = this.readBuffer.subarray(4, 4 + payloadLength).toString("utf8");
      this.readBuffer = this.readBuffer.subarray(4 + payloadLength);

      let frame: IpcFrame;
      try {
        frame = JSON.parse(payload) as IpcFrame;
      } catch {
        continue;
      }

      void this.handleFrame(frame);
    }
  }

  private async handleFrame(frame: IpcFrame): Promise<void> {
    switch (frame.type) {
      case "broadcast":
        for (const handler of this.anyBroadcastHandlers) {
          await handler(frame);
        }
        return;
      case "client-discovery-request":
        this.reply({
          requestId: frame.requestId,
          response: { canHandle: false },
          type: "client-discovery-response"
        });
        return;
      case "client-discovery-response":
        return;
      case "request":
        this.reply({
          error: "no-handler-for-request",
          requestId: frame.requestId,
          resultType: "error",
          type: "response"
        });
        return;
      case "response": {
        const pending = this.pendingResponses.get(frame.requestId);
        if (!pending) {
          return;
        }

        this.pendingResponses.delete(frame.requestId);
        clearTimeout(pending.timer);

        if (frame.resultType === "success" && frame.method === "initialize") {
          this.clientId = String(frame.result?.clientId ?? UNINITIALIZED_CLIENT_ID);
        }

        pending.resolve(frame);
        return;
      }
    }
  }

  private handleSocketClosed(): void {
    if (this.socket) {
      this.socket.removeAllListeners();
    }

    this.socket = null;
    this.clientId = UNINITIALIZED_CLIENT_ID;
    this.readBuffer = Buffer.alloc(0);

    for (const [requestId, pending] of this.pendingResponses.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("connection-closed"));
      this.pendingResponses.delete(requestId);
    }

    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.autoReconnectAttemptCount >= this.maxAutoReconnectAttempts) {
      return;
    }

    this.autoReconnectAttemptCount += 1;
    this.reconnectTimer = this.scheduleTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => {
        this.scheduleReconnect();
      });
    }, this.reconnectDelayMs);
  }

  private reply(frame: IpcClientDiscoveryResponseFrame | IpcResponseFrame): void {
    if (!this.socket || this.socket.destroyed) {
      return;
    }

    this.socket.write(encodeFrame(frame));
  }

  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    options?: { targetClientId?: string }
  ): Promise<IpcResponseFrame> {
    if (!this.socket || this.socket.destroyed) {
      throw new Error("not-connected");
    }

    const requestId = crypto.randomUUID();
    const frame: IpcRequestFrame = {
      method,
      params,
      requestId,
      sourceClientId: this.clientId,
      targetClientId: options?.targetClientId,
      type: "request",
      version: getMethodVersion(method)
    };

    return new Promise<IpcResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(requestId);
        reject(new Error(`IPC request timed out for ${method}.`));
      }, this.requestTimeoutMs);

      this.pendingResponses.set(requestId, {
        reject,
        resolve,
        timer
      });

      this.socket?.write(encodeFrame(frame));
    });
  }
}
