import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import dotenv from "dotenv";

const script = path.resolve("scripts", "setup-bridge.mjs");
const fakeToken = "123456789:" + "a".repeat(35);

async function fixture(t: { after: (callback: () => Promise<void>) => void }) {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const token = path.join(root, "telegram token #1.txt");
  const data = path.join(root, "CodexTelegramBridge", "user-data");
  const config = path.join(data, ".env");
  await writeFile(token, "\uFEFF" + fakeToken + "\r\n", "utf8");
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    env: { ...process.env, LOCALAPPDATA: root, USERPROFILE: root },
    encoding: "utf8"
  });
  return { root, token, data, config, run };
}

test("setup references the absolute token file and configures a numeric owner without printing secrets", async t => {
  const { root, token, config, run } = await fixture(t);
  const args = ["--token-file", token, "--user-id", "4294967298", "--projects-root", root];
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  const content = await readFile(config, "utf8");
  const values = dotenv.parse(content);
  assert.equal(values.BOT_TOKEN_FILE, token);
  assert.equal(values.ALLOWED_TELEGRAM_USER_ID, "4294967298");
  assert.equal(values.PROJECTS_ROOT, root);
  assert.equal(values.VOICE_TRANSCRIPTION_ENABLED, "false");
  assert.ok(![content, result.stdout, result.stderr].some(value => value.includes(fakeToken)));
  const status = run("status");
  assert.equal(status.status, 0);
  assert.deepEqual(JSON.parse(status.stdout), { configuration: "ready", tokenFile: "valid", ownerId: "valid" });
  assert.ok(!status.stdout.includes(token) && !status.stdout.includes(fakeToken));
  assert.ok(!status.stdout.includes(values.ALLOWED_TELEGRAM_USER_ID));
});

test("setup refuses existing settings until explicitly replaced and preserves other values", async t => {
  const { token, data, config, run } = await fixture(t);
  await mkdir(data, { recursive: true });
  const original = [
    "BOT_TOKEN=old-secret",
    "ALLOWED_TELEGRAM_USERNAME=olduser",
    "ALLOWED_TELEGRAM_USER_ID_FILE=oldfile",
    "CUSTOM_SETTING='preserve # this'",
    "VOICE_TRANSCRIPTION_ENABLED=true"
  ].join("\n");
  await writeFile(config, original, "utf8");
  const args = ["--token-file", token, "--user-id", "5555"];
  const refused = run(...args);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /--replace/);
  assert.equal(await readFile(config, "utf8"), original);
  const updated = run(...args, "--replace");
  assert.equal(updated.status, 0, updated.stderr);
  const values = dotenv.parse(await readFile(config, "utf8"));
  assert.equal(values.BOT_TOKEN_FILE, token);
  assert.equal(values.ALLOWED_TELEGRAM_USER_ID, "5555");
  assert.ok(!values.BOT_TOKEN && !values.ALLOWED_TELEGRAM_USERNAME && !values.ALLOWED_TELEGRAM_USER_ID_FILE);
  assert.equal(values.CUSTOM_SETTING, "preserve # this");
  assert.equal(values.VOICE_TRANSCRIPTION_ENABLED, "true");
  assert.ok(!updated.stdout.includes("old-secret") && !updated.stderr.includes("old-secret"));
});

test("setup rejects relative/token arguments and malformed owner IDs before touching configuration", async t => {
  const { token, config, run } = await fixture(t);
  for (const [expected, ...args] of [
    [/absolute path/, "--token-file", "relative.txt", "--user-id", "5"],
    [/Invalid command options/, "--token", fakeToken, "--user-id", "5"],
    [/numeric Telegram user ID/, "--token-file", token, "--user-id=-7"],
    [/numeric Telegram user ID/, "--token-file", token, "--user-id", "4e3"],
    [/numeric Telegram user ID/, "--token-file", token, "--user-id", "4503599627370496"]
  ] as const) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
    assert.ok(!result.stderr.includes(fakeToken));
  }
  await assert.rejects(readFile(config, "utf8"), { code: "ENOENT" });
});

test("replacement with an invalid token file cannot change a usable configuration", async t => {
  const { token, config, run } = await fixture(t);
  const args = ["--token-file", token, "--user-id", "5555"];
  assert.equal(run(...args).status, 0);
  const original = await readFile(config, "utf8");
  await writeFile(token, fakeToken + "\na second line", "utf8");
  const rejected = run(...args, "--replace");
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /one Telegram bot token/);
  assert.ok(!rejected.stderr.includes(fakeToken));
  assert.equal(await readFile(config, "utf8"), original);
});

test("owner lookup requires a matching private, recent challenge and never auto-selects a user", async () => {
  const { findOwnerId } = await import("../scripts/setup-bridge.mjs");
  const now = 1000;
  const message = (id: number, date: number, type: string, text = "bridge-owner:ABCDEF0123456789") =>
    ({ message: { text, date, from: { id, is_bot: false }, chat: { id, type } } });
  const updates = [
    message(1, 999, "group"),
    message(2, 300, "private"),
    message(3, 999, "private", "anything"),
    message(4503599627370000, 999, "private")
  ];
  assert.equal(findOwnerId(updates, "ABCDEF0123456789", now), 4503599627370000);
  assert.equal(findOwnerId([...updates, message(4, 999, "private")], "ABCDEF0123456789", now), null);
});

test("optional token verification redacts failed network and Telegram responses", async () => {
  const { verifyBotToken } = await import("../scripts/setup-bridge.mjs");
  const urlPrefix = "https://api.telegram.org/bot";
  let called = false;
  await verifyBotToken(fakeToken, async (url: string, options: RequestInit) => {
    called = true;
    assert.equal(url, urlPrefix + fakeToken + "/getMe");
    assert.equal(options.redirect, "error");
    return new Response(JSON.stringify({ ok: true, result: { is_bot: true } }));
  });
  assert.equal(called, true);
  for (const fakeFetch of [
    async () => { throw new Error(fakeToken); },
    async () => new Response(JSON.stringify({ ok: false, description: fakeToken }), { status: 401 })
  ]) {
    await assert.rejects(verifyBotToken(fakeToken, fakeFetch), error =>
      error instanceof Error && !error.message.includes(fakeToken) && /Telegram/.test(error.message));
  }
});
