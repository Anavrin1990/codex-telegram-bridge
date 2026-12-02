import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import dotenv from "dotenv";

const help = [
  "Usage:",
  "  setup-bridge.mjs --token-file <absolute-file> --user-id <positive-integer>",
  "    [--projects-root <absolute-folder>] [--verify] [--replace]",
  "  setup-bridge.mjs status",
  "  setup-bridge.mjs owner-id --token-file <absolute-file> --challenge <16-64 hex digits>",
  "",
  "Configuration: %LOCALAPPDATA%\\CodexTelegramBridge\\user-data\\.env",
  "The token must be in a local file, never a command argument.",
  "--verify checks the bot token with Telegram before saving.",
  "--replace updates existing local settings and preserves unrelated values."
].join("\n");

const managedKeys = new Set([
  "BOT_TOKEN", "BOT_TOKEN_FILE", "ALLOWED_TELEGRAM_USERNAME", "ALLOWED_TELEGRAM_USERNAME_FILE",
  "ALLOWED_TELEGRAM_USER_ID", "ALLOWED_TELEGRAM_USER_ID_FILE"
]);
const maxTelegramUserId = 2 ** 52 - 1;
const challengePattern = /^[0-9a-f]{16,64}$/i;

class SetupError extends Error {}

function validOwnerId(value) {
  if (typeof value === "string" && !/^[1-9][0-9]*$/.test(value)) return false;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= maxTelegramUserId;
}

function absolutePath(value, option) {
  if (!value || !path.isAbsolute(value) || /[\r\n\u0000]/.test(value) ||
      (process.platform === "win32" && !/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+\\[^\\/]+)/.test(value))) {
    throw new SetupError(option + " must be a fully qualified absolute path.");
  }
  return path.normalize(value);
}

async function readToken(file) {
  let handle;
  try {
    handle = await open(file, "r");
    if (!(await handle.stat()).isFile()) throw new SetupError("The token path must be a regular file.");
    const buffer = Buffer.alloc(1025);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const token = buffer.subarray(0, bytesRead).toString("utf8").trim();
    if (bytesRead > 1024 || !/^[1-9][0-9]*:[A-Za-z0-9_-]{30,}$/.test(token)) {
      throw new SetupError("The token file must contain one Telegram bot token.");
    }
    return token;
  } catch (error) {
    if (error instanceof SetupError) throw error;
    throw new SetupError("Cannot read the token file. Check that it exists and is readable.");
  } finally {
    await handle?.close();
  }
}

async function requestTelegram(token, method, body, fetcher) {
  let response;
  let result;
  try {
    response = await fetcher("https://api.telegram.org/bot" + token + "/" + method, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new SetupError("Cannot connect to the Telegram Bot API. Check your network and retry.");
  }
  if (response.status === 401 || response.status === 404) {
    throw new SetupError("Telegram rejected the bot token. Check the local token file in BotFather.");
  }
  if (response.status === 409 && method === "getUpdates") {
    throw new SetupError("Telegram reported a polling or webhook conflict. Stop the other client before looking up the owner ID.");
  }
  try {
    result = await response.json();
  } catch {
    throw new SetupError("Telegram returned an invalid response.");
  }
  if (!response.ok || result?.ok !== true) throw new SetupError("Telegram rejected the request.");
  return result.result;
}

export async function verifyBotToken(token, fetcher = fetch) {
  const bot = await requestTelegram(token, "getMe", {}, fetcher);
  if (bot?.is_bot !== true) throw new SetupError("Telegram did not verify a bot account.");
}

export function findOwnerId(updates, challenge, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!challengePattern.test(challenge) || !Array.isArray(updates)) return null;
  const text = "bridge-owner:" + challenge;
  const ids = new Set();
  for (const update of updates) {
    const message = update?.message;
    if (message?.text === text && message.chat?.type === "private" &&
        message.from?.is_bot === false && message.from.id === message.chat.id &&
        typeof message.from.id === "number" && validOwnerId(message.from.id) &&
        Number.isInteger(message.date) && message.date >= nowSeconds - 600 && message.date <= nowSeconds + 15) {
      ids.add(message.from.id);
    }
  }
  return ids.size === 1 ? ids.values().next().value : null;
}

async function readConfig(filename) {
  try {
    return dotenv.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new SetupError("Cannot read the local bridge configuration.");
  }
}

function encodeEnvValue(key, value) {
  for (const quote of ["'", '"', String.fromCharCode(96)]) {
    if (value.includes(quote) || (quote === '"' && /\\[nr]/.test(value))) continue;
    const entry = key + "=" + quote + value + quote;
    if (dotenv.parse(entry)[key] === value) return entry;
  }
  throw new SetupError("A setting cannot be represented in .env safely. Configuration was not changed.");
}

async function writeConfig(filename, values, replaceExisting) {
  const directory = path.dirname(filename);
  const lines = Object.entries(values).map(([key, value]) => encodeEnvValue(key, value));
  const temp = path.join(directory, ".env-" + randomUUID() + ".tmp");
  let staged = false;
  try {
    await mkdir(directory, { recursive: true });
    const handle = await open(temp, "wx", 0o600);
    staged = true;
    try {
      await handle.writeFile("# Configured locally for Codex Telegram Bridge\n" + lines.join("\n") + "\n", "utf8");
    } finally {
      await handle.close();
    }
    if (replaceExisting) {
      await rename(temp, filename);
    } else {
      // A hard link publishes the fully written file atomically without overwriting a concurrent setup.
      await link(temp, filename);
    }
  } catch (error) {
    if (error?.code === "EEXIST") throw new SetupError("Configuration already exists. Use --replace to change it.");
    throw new SetupError("Cannot save configuration. Check permissions for the local bridge user-data folder.");
  } finally {
    if (staged) await rm(temp, { force: true });
  }
}

async function showStatus(filename) {
  const values = await readConfig(filename);
  const owner = validOwnerId(values?.ALLOWED_TELEGRAM_USER_ID);
  let token = "missing";
  if (values?.BOT_TOKEN_FILE) {
    try {
      await readToken(absolutePath(values.BOT_TOKEN_FILE, "BOT_TOKEN_FILE"));
      token = "valid";
    } catch {
      token = "invalid";
    }
  }
  console.log(JSON.stringify({
    configuration: !values ? "missing" : token === "valid" && owner ? "ready" : "incomplete",
    tokenFile: token,
    ownerId: owner ? "valid" : values?.ALLOWED_TELEGRAM_USER_ID ? "invalid" : "missing"
  }));
}

async function main(args) {
  const command = ["status", "owner-id"].includes(args[0]) ? args.shift() : "setup";
  let options;
  try {
    const parsed = parseArgs({
      args,
      options: {
        "token-file": { type: "string" },
        "user-id": { type: "string" },
        "projects-root": { type: "string" },
        challenge: { type: "string" },
        verify: { type: "boolean" },
        replace: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    });
    options = parsed.values;
  } catch {
    // Parser errors can include user-supplied arguments, including accidentally pasted secrets.
    throw new SetupError("Invalid command options. Run with --help. Use a token file, not a token argument.");
  }
  if (options.help) return console.log(help);
  const supported = command === "status" ? [] : command === "owner-id" ? ["token-file", "challenge"]
    : ["token-file", "user-id", "projects-root", "verify", "replace"];
  if (Object.keys(options).some(key => !supported.includes(key))) {
    throw new SetupError("Options do not match this command. Run with --help.");
  }
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData || !path.isAbsolute(localAppData)) throw new SetupError("LOCALAPPDATA is not available.");
  const filename = path.join(localAppData, "CodexTelegramBridge", "user-data", ".env");
  if (command === "status") return showStatus(filename);

  const tokenFile = absolutePath(options["token-file"], "--token-file");
  if (command === "owner-id") {
    if (!challengePattern.test(options.challenge ?? "")) throw new SetupError("--challenge must be 16-64 hexadecimal digits.");
    const token = await readToken(tokenFile);
    // Telegram acknowledges updates only after a higher offset is requested. This lookup supplies no offset.
    const updates = await requestTelegram(token, "getUpdates", { timeout: 0 }, fetch);
    const userId = findOwnerId(updates, options.challenge);
    if (!userId) throw new SetupError("No unique matching private message. Send the challenge to your bot and retry.");
    console.log(JSON.stringify({ userId }));
    return;
  }
  if (!validOwnerId(options["user-id"])) throw new SetupError("--user-id must be a positive numeric Telegram user ID.");
  const original = await readConfig(filename);
  if (original && !options.replace) throw new SetupError("Configuration already exists. Use --replace to change it.");
  const projectsRoot = options["projects-root"] === undefined ? null : absolutePath(options["projects-root"], "--projects-root");
  if (projectsRoot && !(await stat(projectsRoot).catch(() => null))?.isDirectory()) {
    throw new SetupError("--projects-root must name an existing directory.");
  }
  const token = await readToken(tokenFile);
  if (options.verify) await verifyBotToken(token);
  const settings = Object.fromEntries(Object.entries(original ?? {})
    .filter(([key]) => !managedKeys.has(key.toUpperCase())));
  settings.BOT_TOKEN_FILE = tokenFile;
  settings.ALLOWED_TELEGRAM_USER_ID = options["user-id"];
  settings.PROJECTS_ROOT = projectsRoot ?? settings.PROJECTS_ROOT ?? (process.env.USERPROFILE || os.homedir());
  settings.VOICE_TRANSCRIPTION_ENABLED ??= "false";
  await writeConfig(filename, settings, original !== null);
  console.log(JSON.stringify({ configuration: "saved", verifiedBotToken: Boolean(options.verify) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof SetupError ? error.message : "Bridge setup failed. No secret was printed.");
    process.exitCode = 1;
  });
}
