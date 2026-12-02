import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import dotenv from "dotenv";
import { migrateState } from "../scripts/migrate-state.mjs";

test("migration copies local settings without changing the old installation or moving any models and runtimes", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-migrate-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = path.join(root, "old");
  const fresh = path.join(root, "new");
  await fs.mkdir(path.join(old, "data"), { recursive: true });
  const env = "BOT_TOKEN_FILE=old-token.txt\nALLOWED_TELEGRAM_USER_ID=42\nDATA_DIR=data\nVOICE_TRANSCRIPTION_PYTHON_PATH=voice/python.exe\nVOICE_TRANSCRIPTION_MODEL_PATH=big-model";
  await fs.writeFile(path.join(old, ".env"), env);
  await fs.writeFile(path.join(old, "old-token.txt"), "test-token-data");
  await fs.writeFile(path.join(old, "data", "telegram-state.json"), '{"chatStates":{"42":{}}}');
  await fs.writeFile(path.join(old, "data", "private-log.txt"), "not for migration");
  await migrateState(old, fresh);
  assert.equal(await fs.readFile(path.join(old, ".env"), "utf8"), env);
  const config = dotenv.parse(await fs.readFile(path.join(fresh, ".env")));
  const oldRealPath = await fs.realpath(old);
  assert.equal(path.resolve(config.VOICE_TRANSCRIPTION_PYTHON_PATH), path.join(oldRealPath, "voice", "python.exe"));
  assert.equal(path.resolve(config.VOICE_TRANSCRIPTION_MODEL_PATH), path.join(oldRealPath, "big-model"));
  assert.equal(await fs.readFile(config.BOT_TOKEN_FILE, "utf8"), "test-token-data");
  assert.deepEqual(await fs.readdir(fresh), [".env", "telegram-state.json", "token.txt"]);
  await assert.rejects(migrateState(old, fresh), /exists/i);
});

test("migration requires a verified numeric owner for a legacy username-only configuration", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-migrate-owner-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = path.join(root, "old");
  const fresh = path.join(root, "new");
  await fs.mkdir(old);
  await fs.writeFile(path.join(old, ".env"), "BOT_TOKEN=test-token\nALLOWED_TELEGRAM_USERNAME=legacy_owner\n");
  await assert.rejects(migrateState(old, fresh), /numeric Telegram/i);
  await assert.rejects(fs.stat(fresh), { code: "ENOENT" });
  await migrateState(old, fresh, "42");
  assert.equal(dotenv.parse(await fs.readFile(path.join(fresh, ".env"))).ALLOWED_TELEGRAM_USER_ID, "42");
});

test("migration reads an owner ID file when the direct setting is blank", async context => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-migrate-owner-file-"));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const old = path.join(root, "old");
  const fresh = path.join(root, "new");
  await fs.mkdir(old);
  await fs.writeFile(path.join(old, "owner.txt"), "42\n");
  await fs.writeFile(path.join(old, ".env"), "BOT_TOKEN=test-token\nALLOWED_TELEGRAM_USER_ID=\nALLOWED_TELEGRAM_USER_ID_FILE=owner.txt\n");
  await migrateState(old, fresh);
  assert.equal(dotenv.parse(await fs.readFile(path.join(fresh, ".env"))).ALLOWED_TELEGRAM_USER_ID, "42");
});
