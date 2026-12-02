export type AssistantMessagePhase = "commentary" | "final" | "unknown";

export interface AssistantMessage {
  fingerprint: string;
  phase: AssistantMessagePhase;
  text: string;
  timestamp: string;
  turn?: SessionTurnStart;
}

export interface SessionTurnStart {
  parentTurnId: string | null;
  startedAt: number;
}

export type ThreadTransportKind = "ipc" | "cli";

export interface SessionTurnEnd {
  completedAt: number;
  startedAt: number | null;
}

export interface ThreadInfo {
  cwd: string | null;
  firstUserMessage: string | null;
  id: string;
  isIndexed: boolean;
  lastAssistantMessage: AssistantMessage | null;
  lastTurnEnd?: SessionTurnEnd | null;
  lastTurnStart?: SessionTurnStart | null;
  lastUserMessage: string | null;
  sessionFilePath: string | null;
  sessionFileSize?: number;
  source: string | null;
  title: string;
  transportKind: ThreadTransportKind;
  updatedAt: string;
}

export interface ProjectInfo {
  latestThreadUpdatedAt: string | null;
  name: string;
  path: string;
  source: "codex" | "filesystem";
  threadCount: number;
}

export type NotificationMode = "all" | "final" | "mute";

export type ProfileId = "default" | "fast" | "deep";
export type LanguageCode = "ru" | "en";

export const DESKTOP_REASONING_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type DesktopReasoningLevel = typeof DESKTOP_REASONING_LEVELS[number];
export const DESKTOP_MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
export interface DesktopModelOverrides {
  model?: string;
  thinking?: DesktopReasoningLevel;
}

export interface PendingActionState {
  createdAt: string;
  type: "new-chat" | "new-chat-cli" | "search";
}

export interface PersistedChatState {
  desktopOverrides: Record<string, DesktopModelOverrides>;
  favoriteThreadIds: string[];
  language: LanguageCode;
  notificationMode: NotificationMode;
  pendingAction: PendingActionState | null;
  pinnedProjectPaths: string[];
  profileId: ProfileId;
  recentProjectPaths: string[];
  recentThreadIds: string[];
  selectedProjectPath: string | null;
  selectedThreadId: string | null;
}
