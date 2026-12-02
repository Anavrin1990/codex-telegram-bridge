import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { resolveCodexCliPath } from "./codex-cli-path";

dotenv.config({ quiet: true });

export interface AppConfig {
  allowedTelegramUserId: number | null;
  allowedTelegramUsername: string | null;
  botToken: string;
  codexCliPath: string;
  codexHome: string;
  codexIpcPipe: string;
  dataDir: string;
  maxRecents: number;
  pollIntervalMs: number;
  projectsPageSize: number;
  projectsRoot: string;
  threadsPageSize: number;
  uploadsRelativeDir: string;
  voiceTranscriptionEnabled: boolean;
  voiceTranscriptionFfmpegPath: string;
  voiceTranscriptionLanguage: string;
  voiceTranscriptionModelPath: string;
  voiceTranscriptionPythonPath?: string;
  voiceTranscriptionCudaDllDir?: string;
  voiceTranscriptionTimeoutMs: number;
  voiceTranscriptionUseGpu: boolean;
}

function normalizeCodexPipePath(value: string | undefined): string {
  const fallback = "\\\\.\\pipe\\codex-ipc";
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const trimmed = value.trim();

  // Support .env values copied in an escaped form like "\\\\.\\pipe\\codex-ipc".
  if (trimmed.startsWith("\\\\\\\\") || trimmed.includes("\\\\pipe\\\\")) {
    const collapsed = trimmed.replace(/\\\\/g, "\\");
    return collapsed.startsWith("\\\\") ? collapsed : fallback;
  }

  return trimmed;
}

function requireNonEmpty(name: string, value: string | undefined): string {
  if (!value || value.trim().length === 0) {
    throw new Error(`Environment variable ${name} is required.`);
  }

  return value.trim();
}

function readOptionalSecretFile(filePath: string | undefined): string | null {
  if (!filePath || filePath.trim().length === 0) {
    return null;
  }

  const resolvedPath = path.resolve(filePath.trim());
  const content = fs.readFileSync(resolvedPath, "utf8").trim();
  if (!content) {
    throw new Error(`Secret file ${resolvedPath} is empty.`);
  }

  return content;
}

function parseOptionalNumber(value: string | undefined): number | null {
  if (!value || value.trim().length === 0) {
    return null;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Expected integer value, got "${value}".`);
  }

  return parsed;
}

function parseOptionalNumberFromSources(value: string | undefined, filePath: string | undefined): number | null {
  return parseOptionalNumber(value || readOptionalSecretFile(filePath) || undefined);
}

function parseOptionalUsername(value: string | undefined): string | null {
  if (!value || value.trim().length === 0) {
    return null;
  }

  return value.replace(/^@/, "").trim() || null;
}

function parseOptionalUsernameFromSources(value: string | undefined, filePath: string | undefined): string | null {
  return parseOptionalUsername(value || readOptionalSecretFile(filePath) || undefined);
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected positive integer value, got "${value}".`);
  }

  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (!value || value.trim().length === 0) {
    return fallback;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) {
    return true;
  }

  if (["0", "false", "no", "off"].includes(normalized)) {
    return false;
  }

  throw new Error(`Expected boolean value, got "${value}".`);
}

function installedVoiceSettings(dataDir: string): Pick<AppConfig,
  "voiceTranscriptionEnabled" | "voiceTranscriptionModelPath" | "voiceTranscriptionPythonPath" |
  "voiceTranscriptionCudaDllDir" | "voiceTranscriptionUseGpu"> | undefined {
  if (process.env.BRIDGE_INSTALLED_RUNTIME !== "1") return undefined;
  try {
    const text = fs.readFileSync(path.join(dataDir, "voice-settings.json"), "utf8");
    const settings = JSON.parse(text);
    if (settings.enabled === true && ["cpu", "nvidia"].includes(settings.device)
      && typeof settings.modelPath === "string" && path.isAbsolute(settings.modelPath)
      && typeof settings.pythonPath === "string" && path.isAbsolute(settings.pythonPath)
      && (settings.cudaDllDir == null || (typeof settings.cudaDllDir === "string" && path.isAbsolute(settings.cudaDllDir)))) {
      return {
        voiceTranscriptionEnabled: true,
        voiceTranscriptionModelPath: settings.modelPath,
        voiceTranscriptionPythonPath: settings.pythonPath,
        voiceTranscriptionCudaDllDir: settings.cudaDllDir || undefined,
        voiceTranscriptionUseGpu: settings.device === "nvidia"
      };
    }
    return { voiceTranscriptionEnabled: false, voiceTranscriptionModelPath: "", voiceTranscriptionUseGpu: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { voiceTranscriptionEnabled: false, voiceTranscriptionModelPath: "", voiceTranscriptionUseGpu: false };
    }
    // A migrated installation can continue to use the explicit VOICE_* variables from its existing configuration.
    return undefined;
  }
}

export function loadConfig(): AppConfig {
  const userProfile = process.env.USERPROFILE || os.homedir();
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(userProfile, ".codex");
  const allowedTelegramUserId = parseOptionalNumberFromSources(
    process.env.ALLOWED_TELEGRAM_USER_ID,
    process.env.ALLOWED_TELEGRAM_USER_ID_FILE
  );
  const allowedTelegramUsername = parseOptionalUsernameFromSources(
    process.env.ALLOWED_TELEGRAM_USERNAME,
    process.env.ALLOWED_TELEGRAM_USERNAME_FILE
  );
  const dataDir = process.env.DATA_DIR?.trim() || path.join(process.cwd(), "data");
  const botTokenFromFile = readOptionalSecretFile(process.env.BOT_TOKEN_FILE);

  if (process.env.BRIDGE_INSTALLED_RUNTIME === "1" && (!Number.isSafeInteger(allowedTelegramUserId) || allowedTelegramUserId! <= 0)) {
    throw new Error("Configure a positive numeric Telegram owner ID before starting the installed bridge.");
  }
  if (allowedTelegramUserId === null && !allowedTelegramUsername) {
    throw new Error("Set ALLOWED_TELEGRAM_USERNAME or ALLOWED_TELEGRAM_USER_ID in .env.");
  }

  return {
    allowedTelegramUserId,
    allowedTelegramUsername,
    botToken: requireNonEmpty("BOT_TOKEN or BOT_TOKEN_FILE", process.env.BOT_TOKEN || botTokenFromFile || undefined),
    codexCliPath: resolveCodexCliPath({ configuredPath: process.env.CODEX_CLI_PATH, codexHome }),
    codexHome,
    codexIpcPipe: normalizeCodexPipePath(process.env.CODEX_IPC_PIPE),
    dataDir,
    maxRecents: parsePositiveInt(process.env.MAX_RECENTS, 12),
    pollIntervalMs: parsePositiveInt(process.env.POLL_INTERVAL_MS, 1500),
    projectsPageSize: parsePositiveInt(process.env.PROJECTS_PAGE_SIZE, 8),
    projectsRoot: process.env.PROJECTS_ROOT?.trim() || userProfile,
    threadsPageSize: parsePositiveInt(process.env.THREADS_PAGE_SIZE, 8),
    uploadsRelativeDir: process.env.UPLOADS_RELATIVE_DIR?.trim() || ".tg-codex\\uploads",
    voiceTranscriptionEnabled: parseBoolean(process.env.VOICE_TRANSCRIPTION_ENABLED, process.env.BRIDGE_INSTALLED_RUNTIME !== "1"),
    voiceTranscriptionFfmpegPath: process.env.VOICE_TRANSCRIPTION_FFMPEG_PATH?.trim() || "ffmpeg",
    voiceTranscriptionLanguage: process.env.VOICE_TRANSCRIPTION_LANGUAGE?.trim() || "ru",
    voiceTranscriptionModelPath:
      process.env.VOICE_TRANSCRIPTION_MODEL_PATH?.trim() || path.join(dataDir, "models", "ggml-small-q5_1.bin"),
    voiceTranscriptionPythonPath: process.env.VOICE_TRANSCRIPTION_PYTHON_PATH?.trim() || undefined,
    voiceTranscriptionCudaDllDir: process.env.VOICE_TRANSCRIPTION_CUDA_DLL_DIR?.trim() || undefined,
    voiceTranscriptionTimeoutMs: parsePositiveInt(process.env.VOICE_TRANSCRIPTION_TIMEOUT_MS, 120000),
    voiceTranscriptionUseGpu: parseBoolean(process.env.VOICE_TRANSCRIPTION_USE_GPU, true),
    ...installedVoiceSettings(dataDir)
  };
}
