import os from 'node:os';
import path from 'node:path';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, rmdir } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const skillName = 'telegram-bridge';
const source = new URL(`../skills/${skillName}/SKILL.md`, import.meta.url);
const result = { ok: false, client: null, path: null, status: 'error', error: null };
const usage = 'Usage: install-agent-skill.mjs preview|install [--client codex] [--skills-dir <absolute skills folder>]';

function absolute(candidate) {
  return candidate && path.isAbsolute(candidate) && (process.platform !== 'win32' || path.parse(candidate).root.length > 1);
}

async function existing(file) {
  try {
    return await lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function plan(directory, file) {
  const target = await existing(directory);
  if (!target) return 'available';
  if (!target.isDirectory() || target.isSymbolicLink()) return 'conflict';
  const [targetFile, sourceFile] = await Promise.all([existing(file), lstat(source)]);
  if (!targetFile?.isFile() || targetFile.size !== sourceFile.size) return 'conflict';
  const [installed, shipped] = await Promise.all([readFile(file), readFile(source)]);
  return installed.equals(shipped) ? 'already-installed' : 'conflict';
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!['preview', 'install'].includes(command)) throw Error(usage);
  let values;
  try {
    ({ values } = parseArgs({ args, options: { client: { type: 'string' }, 'skills-dir': { type: 'string' } } }));
  } catch {
    throw Error(usage);
  }

  const client = values.client ?? 'codex';
  if (client !== 'codex') throw Error(usage);
  result.client = client;
  const override = values['skills-dir'];
  if (override !== undefined && !absolute(override)) throw Error('--skills-dir must be an absolute path.');
  const root = override ?? path.join(os.homedir(), '.agents', 'skills');
  if (!absolute(root)) throw Error('Cannot resolve a personal skills folder. Set --skills-dir.');

  const directory = path.join(root, skillName);
  result.path = path.join(directory, 'SKILL.md');
  const shipped = await lstat(source).catch(() => null);
  if (!shipped?.isFile() || !shipped.size) throw Error('The bundled Telegram Bridge skill is missing.');
  result.status = await plan(directory, result.path);
  if (command === 'preview' || result.status === 'already-installed') {
    result.ok = true;
    return;
  }
  if (result.status === 'conflict') throw Error('An existing Telegram Bridge skill was left untouched.');

  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    result.status = 'conflict';
    throw Error('An existing Telegram Bridge skill was left untouched.');
  }
  try {
    await copyFile(source, result.path, constants.COPYFILE_EXCL);
  } catch (error) {
    // Only remove the directory if it remains empty. Never remove an existing file.
    await rmdir(directory).catch(() => {});
    throw error;
  }
  result.status = 'installed';
  result.ok = true;
}

try {
  await main();
} catch (error) {
  if (result.status !== 'conflict') result.status = 'error';
  result.error = error.code ? `Could not access the skill files (${error.code}).` : error.message;
}
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exitCode = result.ok ? 0 : 1;
