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
  pythonPath?: string;
  cudaDllDir?: string;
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
  constructor(private readonly config: VoiceTranscriberConfig, private readonly run = runProcess) {}

  async transcribe(input: string | Buffer): Promise<VoiceTranscriptionResult> {
    const startedAt = Date.now();

    if (!this.config.enabled) {
      return this.buildResult(startedAt, null, "Voice transcription is disabled.");
    }

    const modelError = await this.validateModel();
    if (modelError) return this.buildResult(startedAt, null, modelError);

    const transcriptsDir = path.join(this.config.dataDir, "voice-transcripts");
    await fs.mkdir(transcriptsDir, { recursive: true });
    let tryGpu = this.config.useGpu;
    if (tryGpu && this.config.pythonPath && this.config.cudaDllDir) {
      // Migrated installations may point to a moved DLL directory. Never search unrelated folders for DLLs.
      const directory = await fs.stat(this.config.cudaDllDir).catch(() => null);
      if (!directory?.isDirectory()) {
        process.stderr.write("[voice] GPU skipped (cuda-directory-unavailable); using CPU.\n");
        tryGpu = false;
      }
    }
    let lastError: string | null = null;
    for (const useGpu of [tryGpu, false]) {
      const destinationPath = path.join(transcriptsDir, `${crypto.randomUUID()}.txt`);
      try {
        const completed = this.config.pythonPath
          ? await this.transcribeWithPython(this.config.pythonPath, input, destinationPath, useGpu)
          : await this.transcribeWithFfmpeg(input, destinationPath, useGpu);

        if (completed.ok) {
          try {
            const text = (await fs.readFile(destinationPath, "utf8")).trim();
            if (text) return this.buildResult(startedAt, text, null);
            lastError = "Voice transcription produced an empty result.";
          } catch (error) {
            lastError = `Voice transcription output was not readable: ${formatError(error)}`;
          }
        } else {
          lastError = completed.error;
        }
      } finally {
        await fs.unlink(destinationPath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") process.stderr.write("[voice] Temporary transcript could not be removed.\n");
        });
      }
      if (useGpu) process.stderr.write(`[voice] GPU transcription failed (${failureReason(lastError)}); retrying on CPU.\n`);
    }
    return this.buildResult(startedAt, null, lastError);
  }

  private async validateModel(): Promise<string | null> {
    const files = this.config.pythonPath
      ? ["model.bin", "config.json", "tokenizer.json"].map(name => path.join(this.config.modelPath, name))
      : [this.config.modelPath];
    for (const file of files) {
      const stat = await fs.stat(file).catch(() => null);
      if (!stat?.isFile()) return `Voice transcription model file was not found: ${file}`;
    }
    if (this.config.pythonPath) {
      const vocabulary = await Promise.all(["vocabulary.txt", "vocabulary.json"].map(name =>
        fs.stat(path.join(this.config.modelPath, name)).catch(() => null)));
      if (!vocabulary.some(stat => stat?.isFile())) return "Voice transcription model vocabulary was not found.";
    }
    return null;
  }

  private transcribeWithPython(python: string, input: string | Buffer, destinationPath: string, useGpu: boolean): Promise<ProcessResult> {
    const cudaArgs = useGpu && this.config.cudaDllDir ? [path.resolve(this.config.cudaDllDir)] : [];
    const args = [
      "-I", path.join(__dirname, "..", "scripts", "transcribe-faster-whisper.py"),
      typeof input === "string" ? path.resolve(input) : "-",
      path.resolve(this.config.modelPath), path.resolve(destinationPath),
      normalizeLanguage(this.config.language), useGpu ? "cuda" : "cpu", ...cudaArgs
    ];
    return this.run(python, args, this.config.timeoutMs, typeof input === "string" ? undefined : input);
  }

  private transcribeWithFfmpeg(input: string | Buffer, destinationPath: string, useGpu: boolean): Promise<ProcessResult> {
    const filter = [
      `model='${escapeFfmpegFilterValue(this.config.modelPath)}'`,
      `language=${normalizeLanguage(this.config.language)}`,
      `destination='${escapeFfmpegFilterValue(destinationPath)}'`,
      "format=text",
      `use_gpu=${useGpu ? "true" : "false"}`
    ].join(":");

    const args = [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-i",
      typeof input === "string" ? input : "pipe:0",
      "-af",
      `whisper=${filter}`,
      "-f",
      "null",
      "-"
    ];

    return this.run(this.config.ffmpegPath, args, this.config.timeoutMs, typeof input === "string" ? undefined : input);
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

// Decoder errors can contain local paths or input data. Only log fixed categories.
function failureReason(error: string | null): string {
  if (!error) return "inference";
  if (/timed out/i.test(error)) return "timeout";
  if (/out of memory|alloc_failed/i.test(error)) return "out-of-memory";
  if (/(cublas|cudnn|cudart).*?(\.dll|not found|cannot be loaded)/i.test(error)) return "cuda-library";
  if (/empty result|output was not readable/i.test(error)) return "no-output";
  if (/failed to start/i.test(error)) return "launch";
  return "inference";
}

function runProcess(command: string, args: string[], timeoutMs: number, input?: Buffer): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const child = spawn(command, args, {
      stdio: [input ? "pipe" : "ignore", "ignore", "pipe"],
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

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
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
    if (input && child.stdin) {
      // A failed decoder can close its stdin before the write completes. Its exit status reports the error.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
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
