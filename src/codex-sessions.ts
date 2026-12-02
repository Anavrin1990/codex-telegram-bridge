import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isSameOrParentPath, normalizePath } from "./path-utils";
import { AssistantMessage, ProjectInfo, SessionTurnEnd, SessionTurnStart, ThreadInfo, ThreadTransportKind } from "./types";

interface SessionIndexEntry {
  id: string;
  thread_name: string;
  updated_at: string;
}

interface CachedSessionMeta {
  cwd: string | null;
  firstUserMessage: string | null;
  lastAssistantMessage: AssistantMessage | null;
  lastTurnEnd: SessionTurnEnd | null;
  lastTurnStart: SessionTurnStart | null;
  lastUserMessage: string | null;
  mtimeMs: number;
  size: number;
  source: string | null;
  updatedAt: string;
}

interface SavedCodexProject {
  name: string;
  path: string;
}

interface SavedCodexThread {
  id: string;
  cwd: string;
  source: string;
  archived: number;
  name: string | null;
  title: string;
  thread_source: string | null;
}

const SESSION_EDGE_SCAN_BYTES = 2 * 1024 * 1024;
const SESSION_FULL_SCAN_BYTES = SESSION_EDGE_SCAN_BYTES * 2;

export class CodexSessionStore {
  private readonly codexHome: string;
  private parsedSessionCache = new Map<string, CachedSessionMeta>();
  private sessionFilesCache: Map<string, string> | null = null;

  constructor(codexHome: string) {
    this.codexHome = codexHome;
  }

  async getThread(threadId: string): Promise<ThreadInfo | null> {
    const threads = await this.listThreads();
    return threads.find((thread) => thread.id === threadId) ?? null;
  }

  async findTelegramVoiceTranscript(sessionFilePath: string, marker: string): Promise<string | null> {
    const { size } = await fs.stat(sessionFilePath);
    const lines = await readSessionLines(sessionFilePath, size);
    for (let index = lines.length - 1; index >= 0; index--) {
      if (!lines[index].includes(marker)) continue;
      let text: string | null;
      try {
        text = extractTelegramVoiceHistoryInput(JSON.parse(lines[index]));
      } catch {
        continue;
      }
      if (!text) continue;
      const at = text.lastIndexOf(`\n\n${marker}`);
      if (at < 0) continue;
      const match = /^([1-9]\d*)\]$/.exec(text.slice(at + 2 + marker.length));
      if (!match) continue;
      // The length isolates the transcript from any caption or quoted Telegram message.
      const start = at - Number(match[1]);
      if (start >= 0 && (start === 0 || text[start - 1] === "\n")) {
        return text.slice(start, at);
      }
    }
    return null;
  }

  async listDesktopContextIds(): Promise<string[]> {
    const limit = 16;
    let database: DatabaseSync | undefined;
    try {
      database = new DatabaseSync(path.join(this.codexHome, "state_5.sqlite"), { readOnly: true });
      const rows = database.prepare(
        "SELECT id FROM threads WHERE archived = 0 AND source = ? ORDER BY updated_at DESC LIMIT ?"
      ).all("vscode", limit);
      return rows.map(row => String(row.id));
    } catch {
      const threads = await this.listThreads();
      return threads.filter(thread => thread.transportKind === "ipc").slice(0, limit).map(thread => thread.id);
    } finally {
      database?.close();
    }
  }

  async getThreadsForProject(projectPath: string): Promise<ThreadInfo[]> {
    const threads = await this.listThreads();
    return threads
      .filter((thread) => thread.cwd && isSameOrParentPath(projectPath, thread.cwd))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async listProjects(projectsRoot: string): Promise<ProjectInfo[]> {
    const threads = await this.listThreads();
    const projectMap = new Map<string, ProjectInfo>();
    const normalizedRoot = normalizePath(projectsRoot);

    for (const thread of threads) {
      if (!thread.cwd || !isSameOrParentPath(normalizedRoot, thread.cwd)) {
        continue;
      }

      const key = normalizePath(thread.cwd);
      const current = projectMap.get(key);
      if (!current) {
        projectMap.set(key, {
          latestThreadUpdatedAt: thread.updatedAt,
          name: path.basename(thread.cwd),
          path: thread.cwd,
          source: "codex",
          threadCount: 1
        });
        continue;
      }

      current.threadCount += 1;
      if (!current.latestThreadUpdatedAt || thread.updatedAt > current.latestThreadUpdatedAt) {
        current.latestThreadUpdatedAt = thread.updatedAt;
      }
    }

    const filesystemProjects = await this.readFilesystemProjects(projectsRoot);
    for (const filesystemProject of filesystemProjects) {
      const key = normalizePath(filesystemProject);
      if (projectMap.has(key)) {
        continue;
      }

      projectMap.set(key, {
        latestThreadUpdatedAt: null,
        name: path.basename(filesystemProject),
        path: filesystemProject,
        source: "filesystem",
        threadCount: 0
      });
    }

    for (const savedProject of await this.readSavedCodexProjects()) {
      const matchingThreads = threads.filter(
        (thread) => thread.cwd && isSameOrParentPath(savedProject.path, thread.cwd)
      );
      projectMap.set(normalizePath(savedProject.path), {
        latestThreadUpdatedAt: matchingThreads[0]?.updatedAt ?? null,
        name: savedProject.name,
        path: savedProject.path,
        source: "codex",
        threadCount: matchingThreads.length
      });
    }

    return [...projectMap.values()].sort((left, right) => {
      if (left.latestThreadUpdatedAt && right.latestThreadUpdatedAt) {
        return right.latestThreadUpdatedAt.localeCompare(left.latestThreadUpdatedAt);
      }

      if (left.latestThreadUpdatedAt) {
        return -1;
      }

      if (right.latestThreadUpdatedAt) {
        return 1;
      }

      return left.name.localeCompare(right.name, "ru");
    });
  }

  async listThreads(): Promise<ThreadInfo[]> {
    const [indexEntries, sessionFiles, savedThreads] = await Promise.all([
      this.readSessionIndex(), this.scanSessionFiles(), this.readSavedCodexThreads()
    ]);
    const entriesById = new Map(indexEntries.map((entry) => [entry.id, entry]));
    const allThreadIds = new Set<string>([...entriesById.keys(), ...sessionFiles.keys()]);
    const threads: ThreadInfo[] = [];

    for (const threadId of allThreadIds) {
      const savedThread = savedThreads.get(threadId);
      if (savedThread && (savedThread.archived || isInternalSessionSource(savedThread.source) ||
        savedThread.thread_source === "subagent" || savedThread.thread_source === "guardian_review")) {
        continue;
      }
      const indexEntry = entriesById.get(threadId);
      const sessionFilePath = sessionFiles.get(threadId) ?? null;
      const sessionMeta = sessionFilePath ? await this.readSessionMeta(sessionFilePath) : null;
      if (isInternalSessionSource(sessionMeta?.source)) {
        continue;
      }
      const title = sanitizeThreadTitle(savedThread?.name) || sanitizeThreadTitle(indexEntry?.thread_name) ||
        sanitizeThreadTitle(savedThread?.title) || buildThreadTitle(sessionMeta, threadId);
      const updatedAt = pickLatestIsoTimestamp(indexEntry?.updated_at ?? null, sessionMeta?.updatedAt ?? null);
      const source = sessionMeta?.source ?? savedThread?.source ?? null;
      const transportKind = chooseTransportKind(Boolean(indexEntry), source);

      threads.push({
        cwd: sessionMeta?.cwd ?? savedThread?.cwd ?? null,
        firstUserMessage: sessionMeta?.firstUserMessage ?? null,
        id: threadId,
        isIndexed: Boolean(indexEntry),
        lastAssistantMessage: sessionMeta?.lastAssistantMessage ?? null,
        lastTurnEnd: sessionMeta?.lastTurnEnd ?? null,
        lastTurnStart: sessionMeta?.lastTurnStart ?? null,
        lastUserMessage: sessionMeta?.lastUserMessage ?? null,
        sessionFilePath,
        sessionFileSize: sessionMeta?.size,
        source,
        title,
        transportKind,
        updatedAt
      });
    }

    return threads.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async refresh(): Promise<void> {
    this.parsedSessionCache.clear();
    this.sessionFilesCache = null;
  }

  private async readFilesystemProjects(projectsRoot: string): Promise<string[]> {
    const entries = await fs.readdir(projectsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .filter((entry) => !entry.name.startsWith("$"))
      .filter((entry) => entry.name !== "System Volume Information")
      .map((entry) => path.join(projectsRoot, entry.name))
      .sort((left, right) => left.localeCompare(right, "ru"));
  }

  private async readSavedCodexProjects(): Promise<SavedCodexProject[]> {
    const databasePath = path.join(this.codexHome, "state_5.sqlite");
    try {
      await fs.access(databasePath);
    } catch {
      return [];
    }

    let database: DatabaseSync | null = null;
    try {
      database = new DatabaseSync(databasePath, { readOnly: true });
      const rows = database.prepare(
        "SELECT p.name AS name, r.path AS path FROM projects p JOIN project_roots r ON r.project_id = p.id ORDER BY p.position, r.position"
      ).all() as unknown as SavedCodexProject[];
      return rows.filter((project) => project.name && project.path);
    } catch {
      return [];
    } finally {
      database?.close();
    }
  }

  private async readSavedCodexThreads(): Promise<Map<string, SavedCodexThread>> {
    let database: DatabaseSync | null = null;
    try {
      database = new DatabaseSync(path.join(this.codexHome, "state_5.sqlite"), { readOnly: true });
      const columns = new Set((database.prepare("PRAGMA table_info(threads)").all() as { name: string }[])
        .map(column => column.name));
      const name = columns.has("name") ? "name" : "NULL AS name";
      const threadSource = columns.has("thread_source") ? "thread_source" : "NULL AS thread_source";
      const rows = database.prepare(`SELECT id, cwd, source, archived, title, ${name}, ${threadSource} FROM threads`)
        .all() as unknown as SavedCodexThread[];
      return new Map(rows.map(row => [row.id, row]));
    } catch {
      // Older installations may have only rollout files or a different database schema.
      return new Map();
    } finally {
      database?.close();
    }
  }

  private async readSessionIndex(): Promise<SessionIndexEntry[]> {
    const sessionIndexPath = path.join(this.codexHome, "session_index.jsonl");

    try {
      const content = await fs.readFile(sessionIndexPath, "utf8");
      return content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as SessionIndexEntry);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }

      throw error;
    }
  }

  private async readSessionMeta(sessionFilePath: string): Promise<CachedSessionMeta> {
    const stat = await fs.stat(sessionFilePath);
    const cached = this.parsedSessionCache.get(sessionFilePath);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached;
    }

    const lines = await readSessionLines(sessionFilePath, stat.size);
    let cwd: string | null = null;
    let firstUserMessage: string | null = null;
    let lastUserMessage: string | null = null;
    let lastAssistantMessage: AssistantMessage | null = null;
    let lastTurnEnd: SessionTurnEnd | null = null;
    let lastTurnStart: SessionTurnStart | null = null;
    let source: string | null = null;
    let newestTimestamp = stat.mtime.toISOString();

    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      const parsedTimestamp = parseIsoTimestamp(parsed.timestamp);
      if (parsedTimestamp && parsedTimestamp > newestTimestamp) {
        newestTimestamp = parsedTimestamp;
      }

      if (parsed.type === "session_meta") {
        if (parsed.payload?.cwd) {
          cwd = String(parsed.payload.cwd);
        }

        if (parsed.payload?.source) {
          source = typeof parsed.payload.source === "string" ? parsed.payload.source : JSON.stringify(parsed.payload.source);
        }

        const metaTimestamp = parseIsoTimestamp(parsed.payload?.timestamp);
        if (metaTimestamp && metaTimestamp > newestTimestamp) {
          newestTimestamp = metaTimestamp;
        }
      }

      const userMessage = extractUserMessage(parsed)?.replace(/\n\n\[telegram-voice:\d+:-?\d+:\d+:[1-9]\d*\]$/, "");
      if (userMessage) {
        if (!firstUserMessage) {
          firstUserMessage = userMessage;
        }

        lastUserMessage = userMessage;
      }

      lastTurnStart = extractTurnStart(parsed) ?? lastTurnStart;
      const assistantMessage = extractAssistantMessage(parsed, lastTurnStart);
      if (assistantMessage) {
        lastAssistantMessage = assistantMessage;
      }
      lastTurnEnd = extractTurnEnd(parsed) ?? lastTurnEnd;
    }

    const result: CachedSessionMeta = {
      cwd,
      firstUserMessage,
      lastAssistantMessage,
      lastTurnEnd,
      lastTurnStart,
      lastUserMessage,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      source,
      updatedAt: newestTimestamp
    };

    this.parsedSessionCache.set(sessionFilePath, result);
    return result;
  }

  private async scanSessionFiles(): Promise<Map<string, string>> {
    if (this.sessionFilesCache) {
      return this.sessionFilesCache;
    }

    const sessionsRoot = path.join(this.codexHome, "sessions");
    const result = new Map<string, string>();

    const walk = async (directoryPath: string): Promise<void> => {
      const entries = await fs.readdir(directoryPath, { withFileTypes: true });
      for (const entry of entries) {
        const absolutePath = path.join(directoryPath, entry.name);
        if (entry.isDirectory()) {
          await walk(absolutePath);
          continue;
        }

        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
          continue;
        }

        const match = entry.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
        if (match) {
          result.set(match[1], absolutePath);
        }
      }
    };

    try {
      await walk(sessionsRoot);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw error;
      }
    }

    this.sessionFilesCache = result;
    return result;
  }
}

async function readSessionLines(sessionFilePath: string, fileSize: number): Promise<string[]> {
  const handle = await fs.open(sessionFilePath, "r");
  try {
    const readRange = async (position: number, length: number): Promise<string> => {
      const buffer = Buffer.alloc(length);
      let bytesRead = 0;
      while (bytesRead < length) {
        const result = await handle.read(buffer, bytesRead, length - bytesRead, position + bytesRead);
        if (result.bytesRead === 0) {
          break;
        }
        bytesRead += result.bytesRead;
      }
      return buffer.subarray(0, bytesRead).toString("utf8");
    };

    if (fileSize <= SESSION_FULL_SCAN_BYTES) {
      return (await readRange(0, fileSize)).split(/\r?\n/);
    }

    const head = await readRange(0, SESSION_EDGE_SCAN_BYTES);
    const tailPosition = Math.max(0, fileSize - SESSION_EDGE_SCAN_BYTES);
    const tail = await readRange(tailPosition, fileSize - tailPosition);
    const headLines = head.split(/\r?\n/);
    const tailLines = tail.split(/\r?\n/);

    if (!head.endsWith("\n")) {
      headLines.pop();
    }
    if (tailPosition > 0) {
      tailLines.shift();
    }

    return [...headLines, ...tailLines];
  } finally {
    await handle.close();
  }
}

export class SessionFileTailer {
  private currentOffset = 0;
  private readonly filePath: string;
  private interval: NodeJS.Timeout | null = null;
  private leftover = "";
  private readonly onAssistantMessage: (message: AssistantMessage) => void | Promise<void>;
  private readonly onTurnEnd?: (turnEnd: SessionTurnEnd, turn: SessionTurnStart | null) => void;
  private readonly onTurnStart?: () => void;
  private turn: SessionTurnStart | null;
  private reading = false;
  private readonly pollIntervalMs: number;

  constructor(options: {
    filePath: string;
    onAssistantMessage: (message: AssistantMessage) => void | Promise<void>;
    onTurnEnd?: (turnEnd: SessionTurnEnd, turn: SessionTurnStart | null) => void;
    onTurnStart?: () => void;
    initialTurn?: SessionTurnStart | null;
    pollIntervalMs: number;
  }) {
    this.filePath = options.filePath;
    this.onAssistantMessage = options.onAssistantMessage;
    this.onTurnEnd = options.onTurnEnd;
    this.onTurnStart = options.onTurnStart;
    this.turn = options.initialTurn ?? null;
    this.pollIntervalMs = options.pollIntervalMs;
  }

  async start(initialOffset?: number): Promise<void> {
    const stat = await fs.stat(this.filePath);
    this.currentOffset = initialOffset !== undefined && initialOffset <= stat.size ? initialOffset : stat.size;

    this.interval = setInterval(() => {
      void this.tick().catch(error => {
        process.stderr.write(`[session tailer] ${error instanceof Error ? error.message : String(error)}\n`);
      });
    }, this.pollIntervalMs);
  }

  get activeTurn(): SessionTurnStart | null {
    return this.turn;
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private async tick(): Promise<void> {
    // Preserve turn boundaries even when sending a Telegram message takes more than one poll interval.
    if (this.reading) return;
    this.reading = true;
    try {
      await this.readNewRecords();
    } finally {
      this.reading = false;
    }
  }

  private async readNewRecords(): Promise<void> {
    const stat = await fs.stat(this.filePath);
    if (stat.size < this.currentOffset) {
      this.currentOffset = 0;
      this.leftover = "";
      this.turn = null;
    }

    if (stat.size === this.currentOffset) {
      return;
    }

    const handle = await fs.open(this.filePath, "r");
    try {
      const readLength = stat.size - this.currentOffset;
      const buffer = Buffer.alloc(readLength);
      await handle.read(buffer, 0, readLength, this.currentOffset);
      this.currentOffset = stat.size;

      const combined = this.leftover + buffer.toString("utf8");
      const lines = combined.split(/\r?\n/);
      this.leftover = lines.pop() ?? "";

      for (const line of lines) {
        if (!this.interval) return;
        if (!line.trim()) {
          continue;
        }

        let parsed: any;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        const turn = extractTurnStart(parsed);
        if (turn) {
          this.turn = turn;
          this.onTurnStart?.();
        }
        const assistantMessage = extractAssistantMessage(parsed, this.turn);
        if (assistantMessage) {
          await this.onAssistantMessage(assistantMessage);
        }
        const turnEnd = extractTurnEnd(parsed);
        if (turnEnd) {
          this.onTurnEnd?.(turnEnd, this.turn);
          this.turn = null;
        }
      }
    } finally {
      await handle.close();
    }
  }
}

function buildThreadTitle(meta: CachedSessionMeta | null, threadId: string): string {
  const message = meta?.firstUserMessage || meta?.lastUserMessage || "";
  const normalized = sanitizeThreadTitle(message);
  if (normalized) {
    return normalized;
  }

  return `Chat ${threadId.slice(0, 8)}`;
}

function chooseTransportKind(isIndexed: boolean, source: string | null): ThreadTransportKind {
  if (source === "vscode") {
    return "ipc";
  }
  if (source === "exec") {
    return "cli";
  }

  return isIndexed ? "ipc" : "cli";
}

function isInternalSessionSource(source: string | null | undefined): boolean {
  if (!source) {
    return false;
  }
  if (source === "subagent" || source === "guardian_review") {
    return true;
  }
  try {
    const parsed = JSON.parse(source);
    return parsed !== null && typeof parsed === "object" && Object.hasOwn(parsed, "subagent");
  } catch {
    return false;
  }
}

function extractTurnStart(record: any): SessionTurnStart | null {
  if (record?.type !== "event_msg" || record.payload?.type !== "task_started") return null;
  const event = record.payload;
  const startedAt = Date.parse(record.timestamp);
  if (!Number.isFinite(startedAt)) return null;
  const parentTurnId = event.turn_attribution?.parent_turn_id;
  return { startedAt, parentTurnId: typeof parentTurnId === "string" ? parentTurnId : null };
}

function extractTurnEnd(record: any): SessionTurnEnd | null {
  if (record?.type !== "event_msg") return null;
  const event = record.payload;
  if (event?.type !== "task_complete" && event?.type !== "turn_aborted") return null;
  const completedAt = Date.parse(record.timestamp);
  if (!Number.isFinite(completedAt)) return null;
  return { completedAt, startedAt: typeof event.started_at === "number" ? event.started_at * 1000 : null };
}

function extractAssistantMessage(parsedLine: any, turn: SessionTurnStart | null): AssistantMessage | null {
  if (parsedLine?.type !== "response_item") {
    return null;
  }

  if (parsedLine.payload?.type !== "message" || parsedLine.payload?.role !== "assistant") {
    return null;
  }

  const content = Array.isArray(parsedLine.payload.content) ? parsedLine.payload.content : [];
  const text = content
    .filter((entry: any) => entry?.type === "output_text" && typeof entry.text === "string")
    .map((entry: any) => entry.text)
    .join("\n")
    .trim();

  if (!text) {
    return null;
  }

  const rawPhase = parsedLine.payload?.phase;
  const phase = rawPhase === "commentary" ? "commentary"
    : rawPhase === "final" || rawPhase === "final_answer" ? "final" : "unknown";

  return {
    fingerprint: crypto.createHash("sha1").update(`${parsedLine.timestamp}|${phase}|${text}`).digest("hex"),
    phase,
    text,
    timestamp: String(parsedLine.timestamp ?? new Date().toISOString()),
    ...(turn ? { turn } : {})
  };
}

function extractUserMessage(parsedLine: any): string | null {
  if (parsedLine?.type !== "response_item") {
    return null;
  }

  if (parsedLine.payload?.type !== "message" || parsedLine.payload?.role !== "user") {
    return null;
  }

  const content = Array.isArray(parsedLine.payload.content) ? parsedLine.payload.content : [];
  const textParts: string[] = [];

  for (const entry of content) {
    if (entry?.type === "input_text" && typeof entry.text === "string") {
      const value = entry.text.trim();
      if (value && value !== "<image>") {
        textParts.push(value);
      }
      continue;
    }

    if (entry?.type === "input_image") {
      textParts.push("[image]");
      continue;
    }

    if (entry?.type === "input_file") {
      textParts.push("[file]");
    }
  }

  const joined = textParts.join("\n").trim();
  return joined || null;
}

function extractTelegramVoiceHistoryInput(parsedLine: any): string | null {
  const userMessage = extractUserMessage(parsedLine);
  if (userMessage) return userMessage;
  // Desktop's app-tool delivery appears in the rollout as a delegated input, not a user message.
  const payload = parsedLine?.payload;
  if (parsedLine?.type !== "response_item" || payload?.type !== "function_call_output"
    || payload.namespace !== "codex_app" || payload.name !== "send_message_to_thread"
    || typeof payload.output !== "string") return null;
  const wrapper = /^<codex_delegation>\s*<source_thread_id>[\w-]+<\/source_thread_id>\s*<input>([\s\S]*)<\/input>\s*<\/codex_delegation>$/;
  return wrapper.exec(payload.output.trim())?.[1].trim() || null;
}

function parseIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return null;
  }

  return new Date(timestamp).toISOString();
}

function pickLatestIsoTimestamp(primary: string | null, secondary: string | null): string {
  const left = parseIsoTimestamp(primary);
  const right = parseIsoTimestamp(secondary);

  if (left && right) {
    return left > right ? left : right;
  }

  return left || right || new Date().toISOString();
}

function sanitizeThreadTitle(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }

  return normalized.length > 80 ? `${normalized.slice(0, 77).trim()}...` : normalized;
}
