export type AssistantMessagePhase = "commentary" | "final" | "unknown";

export interface AssistantMessage {
  fingerprint: string;
  phase: AssistantMessagePhase;
  text: string;
  timestamp: string;
}

export type ThreadTransportKind = "ipc" | "cli";

export interface ThreadInfo {
  cwd: string | null;
  firstUserMessage: string | null;
  id: string;
  isIndexed: boolean;
  lastAssistantMessage: AssistantMessage | null;
  lastUserMessage: string | null;
  sessionFilePath: string | null;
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

export interface PendingActionState {
  createdAt: string;
  type: "new-chat" | "search";
}

export interface PersistedChatState {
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
