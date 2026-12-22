import crypto from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { normalizePath } from "./path-utils";
import { DesktopModelOverrides, LanguageCode, ProfileId } from "./types";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
type Endpoint = net.NetConnectOpts;
type DesktopTool = "create_thread" | "send_message_to_thread" | "read_thread";
type DesktopOperation = DesktopTool | "status";
export type StopResult = "idle" | "stopped" | "pending" | "changed" | "unavailable";

interface RequestFailureDetails {
  stage: "connect" | "reply" | "encode";
  reason: string;
  requestId?: string;
  code?: string;
  rpcCode?: number;
}

interface ProbeFailure extends RequestFailureDetails {
  round: number;
  endpoint: string;
  callerThreadId: string;
  elapsedMs: number;
}

interface PipeDiscovery {
  round: number;
  endpointCount: number;
  callerCount: number;
  enumerationError?: string;
}

interface DesktopDiagnostic {
  event: "preflight" | "delivery";
  operation: DesktopOperation;
  outcome: "failed" | "recovered" | "accepted";
  threadId?: string;
  elapsedMs: number;
  discoveries?: PipeDiscovery[];
  reason?: string;
  endpoint?: string;
  attempts?: ProbeFailure[];
  failure?: RequestFailureDetails;
}

interface DesktopContext {
  catalog: { projects: Array<{ projectKind: string; hostId: string; path: string; projectId: string }> };
  call(tool: DesktopTool, args: Record<string, unknown>, callerTurnId?: string): Promise<any>;
}
interface AppTools {
  connect(callerThreadIds: string[], operation?: DesktopOperation, threadId?: string, refreshCallers?: () => Promise<string[]>): Promise<DesktopContext>;
}

// The same length-prefixed JSON-RPC protocol used by Codex's bundled app-tools MCP.
export class NativeAppToolsClient implements AppTools {
  constructor(private readonly options: {
    endpoints?: () => Promise<Endpoint[]>;
    timeoutMs?: number;
    retryDelayMs?: number;
    log?: (entry: DesktopDiagnostic) => void;
  } = {}) {}

  async connect(callerThreadIds: string[], operation: DesktopOperation = "status", threadId?: string, refreshCallers?: () => Promise<string[]>): Promise<DesktopContext> {
    const startedAt = Date.now();
    const discoveries: PipeDiscovery[] = [];
    const attempts: ProbeFailure[] = [];
    const preflight = (outcome: "failed" | "recovered", reason?: string) => this.log({
      event: "preflight", outcome, operation, threadId, reason,
      elapsedMs: Date.now() - startedAt, discoveries, attempts
    });
    let lastError: unknown;
    for (const round of [1, 2]) {
      const discovery = this.options.endpoints
        ? { endpoints: await this.options.endpoints(), enumerationError: undefined }
        : await discoverDesktopEndpoints();
      const { endpoints, enumerationError } = discovery;
      const callers = [...new Set(callerThreadIds)];
      discoveries.push({ round, endpointCount: endpoints.length, callerCount: callers.length, enumerationError });

      const result = await this.probe(endpoints, callers, round, attempts, threadId);
      if (result.context) {
        if (round > 1 || attempts.length || enumerationError) preflight("recovered");
        return result.context;
      }
      lastError = result.error ?? lastError;
      if (round === 1) {
        await delay(this.options.retryDelayMs ?? 750);
        if (refreshCallers) callerThreadIds = await refreshCallers();
      }
    }
    const last = discoveries.at(-1)!;
    preflight("failed", !last.endpointCount ? "no-endpoints" : !last.callerCount ? "no-caller-context" : "all-probes-failed");
    throw new Error("Не удалось подключиться к текущей сессии Codex Desktop. Откройте чат в активном аккаунте Codex и повторите запрос.", { cause: lastError });
  }

  private async probe(endpoints: Endpoint[], callers: string[], round: number, attempts: ProbeFailure[], threadId?: string): Promise<{ context?: DesktopContext; error?: unknown }> {
    let lastError: unknown;
    for (const endpoint of endpoints) {
      for (const callerThreadId of callers) {
        const probeStartedAt = Date.now();
        try {
          const catalog = await this.request(endpoint, "list_projects", {}, callerThreadId);
          if (!Array.isArray(catalog?.projects)) {
            throw new DesktopRequestError("Некорректный список проектов Codex Desktop.", { stage: "reply", reason: "invalid-project-catalog" });
          }
          return { context: {
            catalog,
            // Only the read-only probe can be retried.
            call: (tool, args, callerTurnId) => this.deliver(endpoint, tool, args, callerThreadId, callerTurnId, threadId)
          } };
        } catch (error) {
          lastError = error;
          attempts.push({
            round, endpoint: endpointKind(endpoint), callerThreadId, elapsedMs: Date.now() - probeStartedAt,
            ...requestFailure(error)
          });
          if (!(error instanceof DesktopToolRejectedError)) break;
        }
      }
    }
    return { error: lastError };
  }

  private log(entry: DesktopDiagnostic): void {
    if (this.options.log) {
      this.options.log(entry);
    } else {
      const stream = entry.outcome === "failed" ? process.stderr : process.stdout;
      stream.write(`[codex desktop] ${JSON.stringify(entry)}\n`);
    }
  }

  private async deliver(endpoint: Endpoint, tool: DesktopTool, args: Record<string, unknown>, callerThreadId: string, callerTurnId?: string, threadId?: string): Promise<any> {
    const startedAt = Date.now();
    const target = typeof args.threadId === "string" ? args.threadId : threadId;
    try {
      const result = await this.request(endpoint, tool, args, callerThreadId, callerTurnId);
      this.log({
        event: "delivery", outcome: "accepted", operation: tool,
        threadId: typeof result?.threadId === "string" ? result.threadId : target,
        endpoint: endpointKind(endpoint), elapsedMs: Date.now() - startedAt
      });
      return result;
    } catch (error) {
      this.log({
        event: "delivery", outcome: "failed", operation: tool, threadId: target,
        endpoint: endpointKind(endpoint), elapsedMs: Date.now() - startedAt, failure: requestFailure(error)
      });
      throw error;
    }
  }

  private request(endpoint: Endpoint, tool: DesktopTool | "list_projects", args: Record<string, unknown>, callerThreadId: string, callerTurnId?: string): Promise<any> {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const body = Buffer.from(JSON.stringify({ id, jsonrpc: "2.0", method: "tools/call", params: {
        namespace: "codex_app", tool, arguments: args, callerSource: "codex", hostId: "local",
        threadId: callerThreadId, turnId: callerTurnId ?? `mcp-turn-telegram-${id}`, callId: `mcp-call-telegram-${id}`
      } }));
      if (body.length > MAX_FRAME_BYTES) {
        reject(new DesktopRequestError("Запрос к Codex Desktop слишком большой.", { stage: "encode", reason: "request-too-large", requestId: id }));
        return;
      }
      const socket = net.createConnection(endpoint);
      let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let settled = false;
      let stage: RequestFailureDetails["stage"] = "connect";
      const fail = (reason: string, message: string, cause?: unknown) => finish(
        new DesktopRequestError(message, { stage, reason, requestId: id, code: systemErrorCode(cause) }, cause)
      );
      const finish = (error?: Error, result?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        error ? reject(error) : resolve(result);
      };
      const readOnly = tool === "list_projects" || tool === "read_thread";
      const timer = setTimeout(() => fail("timeout", readOnly
        ? "Codex Desktop: timeout"
        : "Codex Desktop не подтвердил запрос. Проверьте состояние чата перед повтором."), this.options.timeoutMs ?? (readOnly ? 5000 : 60000));
      socket.once("connect", () => {
        stage = "reply";
        const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
        socket.write(Buffer.concat([header, body]));
      });
      socket.on("error", error => fail("socket-error", error.message, error));
      socket.on("close", () => fail("socket-closed", "Соединение с Codex Desktop закрылось. Проверьте состояние чата перед повтором."));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32LE(0);
        if (length > MAX_FRAME_BYTES) { fail("response-too-large", "Ответ Codex Desktop слишком большой."); return; }
        if (buffer.length < length + 4) return;
        try {
          const frame = JSON.parse(buffer.subarray(4, length + 4).toString("utf8"));
          if (frame.id !== id || frame.jsonrpc !== "2.0") {
            fail("invalid-rpc-frame", "Некорректный ответ Codex Desktop.");
            return;
          }
          if (frame.error) throw new DesktopToolRejectedError(frame.error.message, id, frame.error.code);
          const text = (frame.result?.contentItems ?? []).filter((item: any) => item.type === "inputText")
            .map((item: any) => item.text).join("\n");
          if (!frame.result?.success) throw new DesktopToolRejectedError(text || "Codex Desktop отклонил запрос.", id);
          finish(undefined, tool === "send_message_to_thread" ? undefined : JSON.parse(text));
        } catch (error) {
          if (error instanceof DesktopToolRejectedError) finish(error);
          else fail("invalid-rpc-payload", "Некорректный ответ Codex Desktop.", error);
        }
      });
    });
  }
}

class DesktopRequestError extends Error {
  constructor(message: string, readonly details: RequestFailureDetails, cause?: unknown) {
    super(message, { cause });
  }
}

export class DesktopToolRejectedError extends DesktopRequestError {
  constructor(message: string, requestId?: string, rpcCode?: unknown) {
    // Capture the code, not the raw RPC text, which may contain application data.
    super(message, {
      stage: "reply", reason: typeof rpcCode === "number" ? "rpc-rejected" : "tool-rejected", requestId,
      rpcCode: typeof rpcCode === "number" ? rpcCode : undefined
    });
  }
}

function systemErrorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? code : undefined;
}

function requestFailure(error: unknown): RequestFailureDetails {
  if (error instanceof DesktopRequestError) return error.details;
  return { stage: "connect", reason: "unexpected-error", code: systemErrorCode(error) };
}

function endpointKind(endpoint: Endpoint): string {
  if (!("path" in endpoint)) return "tcp";
  if (endpoint.path.includes("codex-app-tools-")) return "app-tools-pipe";
  if (endpoint.path.includes("codex-browser-use-")) return "browser-use-pipe";
  return "other-pipe";
}

export function orderDesktopPipeNames(names: string[]): string[] {
  const current = names.filter(name => /^codex-app-tools-[0-9a-f-]+$/i.test(name));
  return current.length ? current : names.filter(name => /^codex-browser-use-[0-9a-f-]+$/i.test(name));
}

async function discoverDesktopEndpoints(): Promise<{ endpoints: Endpoint[]; enumerationError?: string }> {
  const paths = new Set<string>();
  let enumerationError: string | undefined;
  const configured = process.env.CODEX_APP_TOOLS_PIPE_PATH?.trim();
  if (configured) paths.add(configured);
  if (process.platform === "win32") {
    try {
      for (const name of orderDesktopPipeNames(await fs.readdir("\\\\.\\pipe\\"))) {
        paths.add(`\\\\.\\pipe\\${name}`);
      }
    } catch (error) {
      enumerationError = systemErrorCode(error) ?? "ENUMERATION_FAILED";
    }
  }
  return { endpoints: [...paths].map(path => ({ path })), enumerationError };
}

export class DesktopChatCreator {
  constructor(
    private readonly appTools: AppTools = new NativeAppToolsClient(),
    private readonly recentCallers: () => Promise<string[]> = async () => []
  ) {}

  async createChat(options: { cwd: string; callerThreadId: string | null; callerTurnId?: string; prompt: string; images: string[]; profileId?: ProfileId }): Promise<string> {
    const context = await this.connect(options.callerThreadId, "create_thread");
    const project = context.catalog.projects.find(project => project.projectKind === "local" &&
      project.hostId === "local" && typeof project.path === "string" && normalizePath(project.path) === normalizePath(options.cwd));
    if (!project) throw new Error("Этот проект не сохранён в Codex Desktop. Сначала добавьте его в Codex. CLI не запускается.");
    // create_thread accepts text, not image inputs. Preserve local attachments as explicit file references.
    const result = await context.call("create_thread", {
      prompt: withImagePaths(options.prompt, options.images),
      target: { type: "project", projectId: project.projectId, environment: { type: "local" } },
      ...(options.profileId === "fast" ? { thinking: "low" } : options.profileId === "deep" ? { thinking: "xhigh" } : {})
    }, options.callerTurnId);
    if (typeof result?.threadId !== "string" || !result.threadId) {
      throw new Error("Codex принял запрос, но ещё не вернул ID готового чата. Проверьте Desktop перед повторным созданием.");
    }
    return result.threadId;
  }

  async sendMessage(threadId: string, prompt: string, images: string[], callerTurnId?: string, overrides?: DesktopModelOverrides): Promise<void> {
    const context = await this.connect(threadId, "send_message_to_thread");
    await context.call("send_message_to_thread", {
      threadId, hostId: "local", prompt: withImagePaths(prompt, images),
      ...(overrides?.model ? { model: overrides.model } : {}),
      ...(overrides?.thinking ? { thinking: overrides.thinking } : {})
    }, callerTurnId);
  }

  async checkConnection(preferredCaller: string | null): Promise<void> {
    await this.connect(preferredCaller, "status");
  }

  // App Tools has no hard interrupt. Steer the active turn once, then check
  // its status. An accepted message alone is not confirmation of a stop.
  async requestStop(threadId: string, language: LanguageCode, isCurrent: () => Promise<boolean>): Promise<StopResult> {
    const context = await this.connect(threadId, "read_thread");
    const read = async () => {
      const result = await context.call("read_thread", {
        threadId, hostId: "local", turnLimit: 1, itemLimit: 1, maxOutputCharsPerItem: 0
      });
      const thread = result?.thread;
      if (thread?.id !== threadId || thread.hostId !== "local" || thread.kind !== "codex") return null;
      if (thread.status?.type === "idle") return "idle";
      const turn = result.turns?.[0];
      if (thread.status?.type !== "active" || thread.status.activeFlags?.length || turn?.status !== "inProgress" ||
          typeof turn.id !== "string" || !turn.id) return null;
      return { id: turn.id };
    };
    const active = await read();
    if (!active) return "unavailable";
    if (active === "idle") return "idle";
    if (!await isCurrent()) return "changed";
    await context.call("send_message_to_thread", {
      threadId, hostId: "local",
      prompt: language === "ru"
        ? "Стоп. Немедленно прекрати текущую задачу. Не начинай новых действий. Заверши ход коротким подтверждением остановки."
        : "Stop the current task immediately. Take no further actions. End the turn with a brief acknowledgement."
    });
    for (const ms of [500, 1000, 2000, 3000]) {
      await delay(ms);
      const current = await read().catch(() => null);
      if (current === "idle") return "stopped";
      if (!current) return "pending";
      if (current.id !== active.id) return "changed";
    }
    return "pending";
  }

  private async connect(preferredCaller: string | null, operation: DesktopOperation): Promise<DesktopContext> {
    const getCallers = async () => {
      const recent = await this.recentCallers();
      return preferredCaller ? [preferredCaller, ...recent] : recent;
    };
    return this.appTools.connect(await getCallers(), operation, preferredCaller ?? undefined, getCallers);
  }
}

function withImagePaths(prompt: string, images: string[]): string {
  return images.length === 0 ? prompt :
    `${prompt}\n\nПриложенные изображения (откройте и изучите эти локальные файлы):\n${images.join("\n")}`;
}
