import assert from "node:assert/strict";
import test from "node:test";
import { acquireBridgeInstanceLock } from "../src/single-instance";

test("only one Telegram bridge can hold the instance lock", async () => {
  const lockName = `codex-telegram-bridge-test-${process.pid}-${Date.now()}`;
  const first = await acquireBridgeInstanceLock(lockName);

  try {
    await assert.rejects(
      acquireBridgeInstanceLock(lockName),
      /already running/i
    );
  } finally {
    await first.release();
  }

  const next = await acquireBridgeInstanceLock(lockName);
  await next.release();
});
