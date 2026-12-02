import assert from "node:assert/strict";
import test from "node:test";
import { CodexIpcClient } from "../src/codex-ipc";

test("desktop requests use current IPC versions and the turnStart request envelope", async () => {
  const frames: any[] = [];
  const client = new CodexIpcClient("unused-test-pipe");
  (client as any).clientId = "test-client";
  (client as any).socket = {
    destroyed: false,
    write: (encoded: Buffer) => {
      const frame = JSON.parse(encoded.subarray(4).toString("utf8"));
      frames.push(frame);
      queueMicrotask(() => void (client as any).handleFrame({
        type: "response", method: frame.method, requestId: frame.requestId,
        resultType: "success", handledByClientId: "desktop-owner", result: { ok: true }
      }));
    }
  };
  await client.sendUserMessage("test-thread", "D:\\Test project", "Hello", ["D:\\Test project\\photo.png"]);
  const start = frames[0];
  assert.equal(start.version, 2);
  assert.equal(start.params.conversationId, "test-thread");
  assert.equal(start.params.turnStart.request.threadId, "test-thread");
  assert.equal(start.params.turnStart.request.cwd, "D:\\Test project");
  assert.deepEqual(start.params.turnStart.request.input, [
    { type: "text", text: "Hello", text_elements: [] },
    { type: "localImage", path: "D:\\Test project\\photo.png" }
  ]);
  assert.equal(start.params.turnStart.context.inheritThreadSettings, true);
  assert.equal(start.params.turnStart.context.useUserMessageAdmission, undefined);
  assert.match(start.params.turnStart.request.clientUserMessageId, /^[0-9a-f-]{36}$/);
  assert.equal(start.params.turnStartParams, undefined);
  await client.interruptTurn("test-thread");
  assert.equal(frames[1].version, 4);
  assert.equal(frames[1].params.mode, "user-stop");
  assert.equal(await client.discoverThreadOwner("test-thread"), "desktop-owner");
  assert.equal(frames[2].version, 1);
  assert.deepEqual(frames[2].params, { hostId: "local", conversationId: "test-thread" });
});

test("CodexIpcClient performs limited background reconnect attempts then stops", async () => {
  const scheduled: Array<{ callback: () => void; delay: number }> = [];
  const client = new CodexIpcClient("\\\\.\\pipe\\codex-ipc", "telegram-bridge", {
    maxAutoReconnectAttempts: 3,
    reconnectDelayMs: 2000,
    scheduleTimeout: (callback, delay) => {
      scheduled.push({ callback, delay });
      return { hasRef: () => false, ref: () => undefined, refresh: () => ({}) as any, unref: () => ({}) as any } as any;
    }
  });

  (client as any).connect = async () => {
    throw new Error("offline");
  };

  (client as any).handleSocketClosed();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 2000);

  scheduled[0].callback();
  await flushAsync();
  assert.equal(scheduled.length, 2);

  scheduled[1].callback();
  await flushAsync();
  assert.equal(scheduled.length, 3);

  scheduled[2].callback();
  await flushAsync();
  assert.equal(scheduled.length, 3);
});

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
