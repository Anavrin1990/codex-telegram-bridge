import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalVoiceTranscriber } from "../src/voice-transcriber";

test("voice input can go to faster-whisper on stdin and return a UTF-8 transcript", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const modelPath = path.join(dir, "модель");
  const audio = Buffer.from("ogg test bytes");
  await fs.mkdir(modelPath);
  for (const name of ["model.bin", "config.json", "tokenizer.json", "vocabulary.txt"]) await fs.writeFile(path.join(modelPath, name), "");
  const calls: string[] = [];
  const transcriber = new LocalVoiceTranscriber({
    dataDir: dir, enabled: true, ffmpegPath: "ffmpeg", pythonPath: "local-python",
    language: "ru", modelPath, timeoutMs: 120_000, useGpu: false
  }, async (command, args, _timeout, input) => {
    calls.push(command);
    assert.equal(args[0], "-I");
    assert.equal(path.basename(args[1]), "transcribe-faster-whisper.py");
    assert.deepEqual(args.slice(2, 4), ["-", modelPath]);
    assert.deepEqual(input, audio);
    assert.deepEqual(args.slice(5), ["ru", "cpu"]);
    await fs.writeFile(args[4], "Проверка голоса.\n", "utf8");
    return { ok: true, error: null };
  });
  const result = await transcriber.transcribe(audio);
  assert.equal(result.error, null);
  assert.equal(result.text, "Проверка голоса.");
  assert.deepEqual(calls, ["local-python"]);
  assert.deepEqual(await fs.readdir(path.join(dir, "voice-transcripts")), []);
});

test("faster-whisper uses configured CUDA libraries and falls back to CPU if GPU inference fails", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-gpu-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const name of ["model.bin", "config.json", "tokenizer.json", "vocabulary.txt"]) {
    await fs.writeFile(path.join(dir, name), "");
  }
  const cudaDllDir = path.join(dir, "CUDA libraries");
  await fs.mkdir(cudaDllDir);
  const attempts: string[][] = [];
  const transcriber = new LocalVoiceTranscriber({
    dataDir: dir, enabled: true, ffmpegPath: "ffmpeg", pythonPath: "local-python",
    language: "ru", modelPath: dir, timeoutMs: 120_000, useGpu: true, cudaDllDir
  }, async (_command, args) => {
    attempts.push(args.slice(6));
    if (args[6] === "cuda") return { ok: false, error: "CUDA out of memory" };
    await fs.writeFile(args[4], "Голос распознан.", "utf8");
    return { ok: true, error: null };
  });
  const result = await transcriber.transcribe(path.join(dir, "voice.ogg"));
  assert.equal(result.text, "Голос распознан.");
  assert.deepEqual(attempts, [["cuda", cudaDllDir], ["cpu"]]);
});

test("faster-whisper accepts CTranslate2 models with vocabulary.json", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-vocab-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const name of ["model.bin", "config.json", "tokenizer.json", "vocabulary.json"]) {
    await fs.writeFile(path.join(dir, name), "{}");
  }
  const transcriber = new LocalVoiceTranscriber({
    dataDir: dir, enabled: true, ffmpegPath: "ffmpeg", pythonPath: "local-python",
    language: "ru", modelPath: dir, timeoutMs: 120_000, useGpu: false
  }, async (_command, args) => {
    await fs.writeFile(args[4], "Распознано.", "utf8");
    return { ok: true, error: null };
  });
  assert.equal((await transcriber.transcribe(Buffer.from("voice"))).text, "Распознано.");
});

test("an empty result or an inference error gets exactly one retry", async context => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-voice-retry-"));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const modelPath = path.join(dir, "test.bin");
  await fs.writeFile(modelPath, "");
  const audio = Buffer.from("voice");
  const attempts: Buffer[] = [];
  const transcriber = new LocalVoiceTranscriber({
    dataDir: dir, enabled: true, ffmpegPath: "ffmpeg", language: "ru", modelPath,
    timeoutMs: 5_000, useGpu: false
  }, async (_command, args, _timeout, input) => {
    attempts.push(input!);
    assert.equal(args[args.indexOf("-i") + 1], "pipe:0");
    if (attempts.length === 1) return { ok: true, error: null }; // No transcript file was produced.
    return { ok: false, error: "recognition failed again" };
  });
  const result = await transcriber.transcribe(audio);
  assert.equal(result.text, null);
  assert.equal(result.error, "recognition failed again");
  assert.deepEqual(attempts, [audio, audio]);
});
