import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { CodexCliBridge } from "../src/codex-cli";

test("a missing CLI fails the explicit CLI run without an unobserved start rejection", async () => {
  const launch = (() => { throw Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" }); }) as typeof spawn;
  const run = new CodexCliBridge("C:\\missing\\codex.exe", launch).resumeSession({
    cwd: process.cwd(), sessionId: "test", prompt: "test"
  });
  await assert.rejects(run.completed, /Codex CLI.*was not found.*Desktop chats do not require/i);
});

test("create and resume CLI use a hidden console and preserve arguments and responses", async () => {
  const calls: { args: string[]; options: any }[] = [];
  const children: any[] = [];
  const spawnProcess = ((_file: string, args: string[], options: any) => {
    calls.push({ args, options });
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true
    });
    children.push(child);
    return child;
  }) as typeof spawn;
  const bridge = new CodexCliBridge(process.execPath, spawnProcess);
  const options = { cwd: process.cwd(), prompt: "Test prompt", images: ["test image.png"], profileId: "fast" as const };
  for (const resume of [false, true]) {
    const run = resume ? bridge.resumeSession({ ...options, sessionId: "test-thread" }) : bridge.createSession(options);
    const call = calls.at(-1)!;
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.cwd, options.cwd);
    assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
    assert.ok(call.args.includes('model_reasoning_effort="low"'));
    assert.ok(call.args.includes("test image.png"));
    assert.equal(call.args.at(-1), options.prompt);
    assert.equal(call.args.includes("resume"), resume);
    assert.equal(call.args.includes("-C"), !resume);
    const child = children.at(-1)!;
    child.stdout.write('{"type":"thread.started","thread_id":"test-thread"}\n');
    child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"TEST_OK"}}\n');
    child.emit("close", 0, null);
    assert.equal(await run.threadStarted, "test-thread");
    const result = await run.completed;
    assert.equal(result.exitCode, 0);
    assert.equal(result.lastAssistantText, "TEST_OK");
  }
});
