import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface VoiceTranscriberConfig {
  dataDir: string;
  enabled: boolean;
  ffmpegPath: string;
  language: string;
  modelPath: string;
  timeoutMs: number;
  useGpu: boolean;
}

export interface VoiceTranscriptionResult {
  elapsedMs: number;
  error: string | null;
  modelPath: string;
  text: string | null;
}

export class LocalVoiceTranscriber {
  constructor(private readonly config: VoiceTranscriberConfig) {}

  async transcribe(filePath: string): Promise<VoiceTranscriptionResult> {
    const startedAt = Date.now();

    if (!this.config.enabled) {
      return this.buildResult(startedAt, null, "Voice transcription is disabled.");
    }

    try {
      const modelStat = await fs.stat(this.config.modelPath);
      if (!modelStat.isFile()) {
        return this.buildResult(startedAt, null, `Voice transcription model is not a file: ${this.config.modelPath}`);
      }
    } catch {
      return this.buildResult(startedAt, null, `Voice transcription model was not found: ${this.config.modelPath}`);
    }

    const transcriptsDir = path.join(this.config.dataDir, "voice-transcripts");
    await fs.mkdir(transcriptsDir, { recursive: true });
    const destinationPath = path.join(transcriptsDir, `${crypto.randomUUID()}.txt`);
    const filter = [
      `model='${escapeFfmpegFilterValue(this.config.modelPath)}'`,
      `language=${normalizeLanguage(this.config.language)}`,
      `destination='${escapeFfmpegFilterValue(destinationPath)}'`,
      "format=text",
      `use_gpu=${this.config.useGpu ? "true" : "false"}`
    ].join(":");

    const args = [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-i",
      filePath,
      "-af",
      `whisper=${filter}`,
      "-f",
      "null",
      "-"
    ];

    const completed = await runProcess(this.config.ffmpegPath, args, this.config.timeoutMs);
    if (!completed.ok) {
      return this.buildResult(startedAt, null, completed.error);
    }

    try {
      const text = (await fs.readFile(destinationPath, "utf8")).trim();
      return this.buildResult(startedAt, text || null, text ? null : "Voice transcription produced an empty result.");
    } catch (error) {
      return this.buildResult(startedAt, null, `Voice transcription output was not readable: ${formatError(error)}`);
    }
  }

  private buildResult(startedAt: number, text: string | null, error: string | null): VoiceTranscriptionResult {
    return {
      elapsedMs: Date.now() - startedAt,
      error,
      modelPath: this.config.modelPath,
      text
    };
  }
}

interface ProcessResult {
  error: string | null;
  ok: boolean;
}

function runProcess(command: string, args: string[], timeoutMs: number): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(command, args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true
    });

    const finish = (result: ProcessResult): void => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (error) => {
      finish({
        error: `Failed to start local voice transcription tool: ${formatError(error)}`,
        ok: false
      });
    });

    child.once("close", (exitCode, signal) => {
      if (timedOut) {
        finish({
          error: `Voice transcription timed out after ${timeoutMs} ms.`,
          ok: false
        });
        return;
      }

      if (exitCode === 0) {
        finish({
          error: null,
          ok: true
        });
        return;
      }

      const detail = stderr.trim() || `exit code ${exitCode}${signal ? `, signal ${signal}` : ""}`;
      finish({
        error: `Voice transcription failed: ${detail.slice(-1200)}`,
        ok: false
      });
    });
  });
}

function escapeFfmpegFilterValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeLanguage(language: string): string {
  const trimmed = language.trim().toLowerCase();
  return /^[a-z]{2,3}$/.test(trimmed) || trimmed === "auto" ? trimmed : "auto";
}
