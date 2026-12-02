import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";

const PATHS = [
  "PROJECTS_ROOT", "CODEX_HOME", "CODEX_CLI_PATH", "VOICE_TRANSCRIPTION_MODEL_PATH",
  "VOICE_TRANSCRIPTION_PYTHON_PATH", "VOICE_TRANSCRIPTION_CUDA_DLL_DIR", "VOICE_TRANSCRIPTION_FFMPEG_PATH"
];
const SECRET_FILES = {
  BOT_TOKEN_FILE: "token.txt",
  ALLOWED_TELEGRAM_USER_ID_FILE: "owner-id.txt",
  ALLOWED_TELEGRAM_USERNAME_FILE: "owner-username.txt"
};

export async function migrateState(source, destination, verifiedOwnerId) {
  if (!path.isAbsolute(source) || !path.isAbsolute(destination)) throw new Error("Use absolute paths.");
  source = await fs.realpath(source);
  destination = path.resolve(destination);
  if (await fs.lstat(destination).catch(error => { if (error.code !== "ENOENT") throw error; return null; })) {
    throw new Error("The destination already exists. Existing settings were not touched.");
  }
  const env = dotenv.parse(await fs.readFile(path.join(source, ".env")));
  const previousData = path.resolve(source, env.DATA_DIR || "data");
  const moved = Object.create(null);
  for (const [key, file] of Object.entries(SECRET_FILES)) {
    if (!env[key]) continue;
    const content = await fs.readFile(path.resolve(source, env[key]));
    if (!content.toString().trim() || content.length > 16_384) throw new Error("A source credential file is missing or invalid.");
    moved[file] = content;
    env[key] = path.join(destination, file);
  }
  if (!(env.BOT_TOKEN || env.BOT_TOKEN_FILE)) throw new Error("The source is missing Telegram credentials.");
  const owner = verifiedOwnerId?.trim() || env.ALLOWED_TELEGRAM_USER_ID?.trim() || moved["owner-id.txt"]?.toString().trim() || "";
  if (!/^[1-9]\d{0,15}$/.test(owner) || !Number.isSafeInteger(Number(owner))) {
    throw new Error("Supply the verified numeric Telegram owner ID to migrate a username-only setup.");
  }
  env.ALLOWED_TELEGRAM_USER_ID = owner;
  for (const key of PATHS) {
    const value = env[key];
    if (!value) continue;
    // Bare executable names still resolve through PATH. Local executables are kept in their original location.
    if (key.endsWith("_CLI_PATH") || key.endsWith("_FFMPEG_PATH")) {
      if (!/[\\/]/.test(value)) continue;
    }
    env[key] = path.resolve(source, value);
  }
  env.DATA_DIR = destination;
  for (const key of [...PATHS, ...Object.keys(SECRET_FILES), "DATA_DIR"]) {
    if (env[key]) env[key] = env[key].replaceAll("\\", "/");
  }
  const lines = Object.entries(env).map(([key, value]) => {
    if (!/^[A-Z_][A-Z_\d]*$/.test(key)) throw new Error("A source configuration key is not supported for safe migration.");
    if (!/[\r\n'\0]/.test(value)) return `${key}='${value}'`;
    if (!/[\r\n`\0]/.test(value)) return `${key}=\`${value}\``;
    throw new Error("A source configuration value must be migrated manually.");
  });
  const envContents = `${lines.join("\n")}\n`;
  if (Object.entries(env).some(([key, value]) => dotenv.parse(envContents)[key] !== value)) {
    throw new Error("Could not migrate the configuration losslessly.");
  }
  const state = await fs.readFile(path.join(previousData, "telegram-state.json")).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (state) {
    const parsed = JSON.parse(state);
    if (!parsed?.chatStates || typeof parsed.chatStates !== "object") throw new Error("The previous Telegram state is invalid.");
    const chatStates = Object.hasOwn(parsed.chatStates, owner) ? { [owner]: parsed.chatStates[owner] } : {};
    moved["telegram-state.json"] = JSON.stringify({ ...parsed, chatStates }, null, 2);
  }
  moved[".env"] = envContents;
  const parent = path.dirname(destination);
  await fs.mkdir(parent, { recursive: true });
  const stage = await fs.mkdtemp(path.join(parent, ".bridge-migration-"));
  try {
    for (const [file, data] of Object.entries(moved)) {
      await fs.writeFile(path.join(stage, file), data, { flag: "wx", mode: 0o600 });
    }
    if (await fs.lstat(destination).catch(error => { if (error.code !== "ENOENT") throw error; return null; })) {
      throw new Error("The destination appeared during migration. Existing settings were not touched.");
    }
    await fs.rename(stage, destination);
  } finally {
    for (const file of Object.keys(moved)) await fs.unlink(path.join(stage, file)).catch(() => {});
    await fs.rmdir(stage).catch(() => {});
  }
  return { migrated: true, telegramStateCopied: state !== null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrateState(process.argv[2] || "", process.argv[3] || "", process.argv[4]).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(error.code ? `Migration failed (${error.code}).` : error.message);
    process.exitCode = 1;
  });
}
