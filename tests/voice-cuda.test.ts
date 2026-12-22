import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { LocalVoiceTranscriber } from "../src/voice-transcriber";

async function setup(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-cuda-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const file of ["model.bin", "config.json", "tokenizer.json", "vocabulary.json"]) {
    await fs.writeFile(path.join(dir, file), "{}");
  }
  const logs: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => { logs.push(line); return true; });
  const config = {
    dataDir: dir, enabled: true, ffmpegPath: "ffmpeg", pythonPath: "local-python",
    language: "ru", modelPath: dir, timeoutMs: 120_000, useGpu: true,
    cudaDllDir: path.join(dir, "private-path")
  };
  return { config, logs };
}

test("a relocated CUDA directory skips the broken GPU launch and is rechecked on the next voice", async t => {
  const { config, logs } = await setup(t);
  const attempts: string[][] = [];
  const voice = new LocalVoiceTranscriber(config, async (_command, args) => {
    attempts.push(args.slice(6));
    await fs.writeFile(args[4], "Речь.");
    return { ok: true, error: null };
  });
  assert.equal((await voice.transcribe(Buffer.from("sample"))).text, "Речь.");
  await fs.mkdir(config.cudaDllDir);
  assert.equal((await voice.transcribe(Buffer.from("sample"))).text, "Речь.");
  assert.deepEqual(attempts, [["cpu"], ["cuda", config.cudaDllDir]]);
  assert.deepEqual(logs, ["[voice] GPU skipped (cuda-directory-unavailable); using CPU.\n"]);
});

test("GPU fallback reports a fixed reason, never decoder stderr or audio", async t => {
  const { config, logs } = await setup(t);
  await fs.mkdir(config.cudaDllDir);
  const audio = Buffer.from("private-audio");
  for (const [error, reason] of [
    ["CUDA out of memory", "out-of-memory"],
    ["Library cublas64_12.dll is not found or cannot be loaded", "cuda-library"],
    ["Voice transcription timed out", "timeout"],
    ["unrecognized failure", "inference"]
  ]) {
    const voice = new LocalVoiceTranscriber(config, async (_command, args, _timeout, input) => {
      assert.equal(input, audio);
      if (args[6] === "cuda") return { ok: false, error: error + ": " + config.cudaDllDir + " " + audio };
      await fs.writeFile(args[4], "Речь.");
      return { ok: true, error: null };
    });
    assert.equal((await voice.transcribe(audio)).text, "Речь.");
    assert.deepEqual(logs.splice(0), [`[voice] GPU transcription failed (${reason}); retrying on CPU.\n`]);
  }
  assert.deepEqual(await fs.readdir(path.join(config.dataDir, "voice-transcripts")), []);
});
