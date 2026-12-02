import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const runFile = promisify(execFile);
const lock = JSON.parse(await fs.readFile(new URL('voice-pack-lock.json', import.meta.url), 'utf8'));
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const hash = (value) => createHash('sha256').update(value).digest('hex');
const lockedName = (prefix, version, component) => `${prefix}-${version}-${hash(JSON.stringify(component)).slice(0, 12)}`;
const cudaFiles = ['cudart64_12.dll', 'cublas64_12.dll', 'cublasLt64_12.dll', 'cudnn64_9.dll'];
const cacheRepos = [
  'Systran--faster-whisper-small', 'Systran--faster-whisper-base', 'Systran--faster-whisper-tiny',
  'Systran--faster-whisper-medium', 'Systran--faster-whisper-large-v3', 'Systran--faster-whisper-large-v2',
  'Systran--faster-whisper-large-v1', 'mobiuslabsgmbh--faster-whisper-large-v3-turbo',
].map(repo => `models--${repo}`);
const valueFlags = ['device', 'voice-dir', 'model-path', 'python-path', 'cuda-dll-dir'];
const downloadFlags = ['download-runtime', 'download-model', 'download-cuda'];

function parse(args) {
  const [command, ...rest] = args;
  if (!['probe', 'prepare', 'smoke'].includes(command)) throw Error('Usage: voice-pack.mjs probe|prepare|smoke --device cpu|nvidia. See docs/voice-pack.md.');
  const options = { command };
  for (let i = 0; i < rest.length; i++) {
    if (!rest[i].startsWith('--')) throw Error('Invalid voice pack argument.');
    const name = rest[i].slice(2);
    if (Object.hasOwn(options, name)) throw Error(`Repeated --${name} argument.`);
    if (valueFlags.includes(name)) {
      options[name] = rest[++i];
      if (!options[name] || options[name].startsWith('--')) throw Error(`Missing value for --${name}.`);
      if (name !== 'device' && !path.isAbsolute(options[name])) throw Error(`--${name} requires an absolute path.`);
    } else if (downloadFlags.includes(name)) {
      if (command !== 'prepare') throw Error('Download switches are only allowed with prepare.');
      options[name] = true;
    } else {
      throw Error('Unknown voice pack argument.');
    }
  }
  if (!['cpu', 'nvidia'].includes(options.device)) throw Error('Select --device cpu or --device nvidia.');
  if (options.device === 'cpu' && (options['download-cuda'] || options['cuda-dll-dir'])) throw Error('CUDA options require --device nvidia.');
  return options;
}

function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function contained(root, entry) {
  const resolved = await fs.realpath(entry).catch(() => null);
  return Boolean(resolved && inside(root, resolved));
}

async function nonemptyFile(file, root) {
  if (root && !await contained(root, file)) return false;
  const stat = await fs.stat(file).catch(() => null);
  return Boolean(stat?.isFile() && stat.size > 0);
}

async function modelLooksUsable(directory, root) {
  if (root && !await contained(root, directory)) return false;
  const has = (name) => nonemptyFile(path.join(directory, name), root);
  return (await Promise.all(['model.bin', 'config.json', 'tokenizer.json'].map(has))).every(Boolean)
    && (await has('vocabulary.txt') || await has('vocabulary.json'));
}

async function findCachedModel() {
  const home = process.env.USERPROFILE || os.homedir();
  const realHome = await fs.realpath(home).catch(() => null);
  if (!realHome) return null;
  const hub = path.join(realHome, '.cache', 'huggingface', 'hub');
  const realHub = await fs.realpath(hub).catch(() => null);
  if (!realHub || path.relative(hub, realHub)) return null;
  for (const repo of cacheRepos) {
    const repository = path.join(hub, repo);
    const realRepository = await fs.realpath(repository).catch(() => null);
    if (!realRepository || path.relative(repository, realRepository)) continue;
    const dir = path.join(repository, 'snapshots');
    if (!await contained(realRepository, dir)) continue;
    const revisions = (await fs.readdir(dir).catch(() => [])).filter(name => /^[0-9a-f]{40}$/.test(name));
    revisions.sort();
    const headFile = path.join(repository, 'refs', 'main');
    const head = await nonemptyFile(headFile, realRepository) ? (await fs.readFile(headFile, 'utf8').catch(() => '')).trim() : '';
    if (revisions.includes(head)) revisions.unshift(...revisions.splice(revisions.indexOf(head), 1));
    for (const revision of revisions) {
      const value = path.join(dir, revision);
      if (await modelLooksUsable(value, realRepository)) return value;
    }
  }
  return null;
}

async function compatibleCudaDir(directory, root) {
  return (await Promise.all(cudaFiles.map(name => nonemptyFile(path.join(directory, name), root)))).every(Boolean);
}

async function findInstalledCuda() {
  const programFiles = process.env.ProgramFiles;
  if (!programFiles || !path.isAbsolute(programFiles)) return null;
  const base = path.join(programFiles, 'NVIDIA GPU Computing Toolkit', 'CUDA');
  const trusted = await fs.realpath(programFiles).catch(() => null);
  if (!trusted || !await contained(trusted, base)) return null;
  const dirs = (await fs.readdir(base).catch(() => [])).filter(name => /^v12\.\d+$/.test(name));
  dirs.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of dirs) {
    const bin = path.join(base, dir, 'bin');
    if (await compatibleCudaDir(bin, trusted)) return bin;
  }
  return null;
}

function assetUrl(value, source, hfSource) {
  const url = new URL(value, source);
  const hf = url.hostname === 'huggingface.co' || url.hostname.endsWith('.huggingface.co') || url.hostname.endsWith('.hf.co');
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(['www.python.org', 'files.pythonhosted.org', 'developer.download.nvidia.com'].includes(url.hostname) || hf) ||
      (source && url.hostname !== source.hostname && !(hfSource && hf))) {
    throw Error('Download redirected to an untrusted URL.');
  }
  return url;
}

export async function downloadVerified(asset, destination, request = fetch) {
  if (!/^[\w.-]+$/.test(asset.name) || ['.', '..'].includes(asset.name) || !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0) throw Error('Invalid download lock entry.');
  let url = assetUrl(asset.url);
  const signal = AbortSignal.timeout(20 * 60 * 1000);
  let response;
  const hfSource = url.hostname === 'huggingface.co';
  for (let redirects = 0; ; redirects++) {
    try {
      response = await request(url, { redirect: 'manual', signal });
    } catch (error) {
      throw Error(`Could not download ${asset.name}: ${error.cause?.code || error.name}.`);
    }
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location || redirects >= 6) throw Error(`Too many or invalid redirects for ${asset.name}.`);
    url = assetUrl(location, url, hfSource);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error(`Could not download ${asset.name}: HTTP ${response.status}.`);
  }
  const digest = createHash('sha256');
  let bytes = 0;
  const counter = new Transform({ transform(chunk, _encoding, callback) {
    bytes += chunk.length;
    if (bytes > asset.size) callback(Error(`Unexpected download size for ${asset.name}.`));
    else { digest.update(chunk); callback(null, chunk); }
  } });
  let handle;
  try {
    handle = await fs.open(destination, 'wx');
  } catch (error) {
    await response.body.cancel();
    throw error;
  }
  try {
    await pipeline(Readable.fromWeb(response.body), counter, handle.createWriteStream(), { signal });
    if (bytes !== asset.size) throw Error(`Unexpected download size for ${asset.name}.`);
    if (digest.digest('hex') !== asset.sha256) throw Error(`SHA-256 mismatch for ${asset.name}.`);
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(destination).catch(() => {});
    throw error;
  }
}

function cleanEnv(dllDir) {
  const env = {};
  for (const name of ['SystemRoot', 'SystemDrive', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  env.PATH = [dllDir, env.SystemRoot && path.join(env.SystemRoot, 'System32'), env.SystemRoot].filter(Boolean).join(path.delimiter);
  env.HF_HUB_OFFLINE = '1';
  env.HF_HUB_DISABLE_TELEMETRY = '1';
  return env;
}

async function runLocal(tool, args, cwd, dllDir) {
  try {
    await runFile(tool, args, { cwd, env: cleanEnv(dllDir), windowsHide: true, timeout: 180000, maxBuffer: 256 * 1024 });
  } catch (error) {
    const detail = (error.stderr || '').trim().slice(-1800) || error.code || error.signal || error.name;
    throw Error(`${path.basename(tool)}: ${detail}`);
  }
}

async function extractZip(archive, destination) {
  await fs.mkdir(destination);
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  await runLocal(tar, ['-xf', archive, '-C', destination], destination);
}

async function ready(directory, root) {
  const marker = path.join(directory, '.voice-pack-ready');
  return await nonemptyFile(marker, root) && (await fs.readFile(marker, 'utf8')) === path.basename(directory);
}

async function installComponent(voiceDir, destination, installer) {
  await fs.mkdir(voiceDir, { recursive: true });
  const realVoiceDir = await fs.realpath(voiceDir);
  const stage = await fs.mkdtemp(path.join(realVoiceDir, '.voice-pack-'));
  const payload = path.join(stage, 'payload');
  try {
    if (await fs.lstat(destination).catch(() => null)) throw Error(`Incomplete voice component directory already exists: ${destination}. Move it out of the voice folder and retry.`);
    await installer(stage, payload);
    await fs.writeFile(path.join(payload, '.voice-pack-ready'), path.basename(destination), { flag: 'wx' });
    try {
      await fs.rename(payload, destination);
    } catch (error) {
      if (!await ready(destination, realVoiceDir)) throw error;
    }
  } finally {
    const checked = await fs.realpath(stage).catch(() => null);
    if (checked && path.dirname(checked) === realVoiceDir && path.basename(checked).startsWith('.voice-pack-')) {
      await fs.rm(checked, { recursive: true, force: true, maxRetries: 2 });
    }
  }
}

async function installRuntime(stage, payload) {
  const pythonZip = path.join(stage, lock.runtime.python.name);
  await downloadVerified(lock.runtime.python, pythonZip);
  await extractZip(pythonZip, payload);
  const wheelPaths = [];
  for (const wheel of lock.runtime.wheels) {
    const filename = path.join(stage, wheel.name);
    await downloadVerified(wheel, filename);
    wheelPaths.push(filename);
  }
  const python = path.join(payload, 'python.exe');
  await runLocal(python, ['-I', '-B', script('voice-pack-helper.py'), path.join(payload, 'Lib', 'site-packages'), ...wheelPaths], payload);
  const abi = lock.runtime.version.split('.').slice(0, 2).join('');
  await fs.writeFile(path.join(payload, `python${abi}._pth`), `python${abi}.zip\n.\nLib/site-packages\n`);
  await runLocal(python, ['-I', '-B', script('transcribe-faster-whisper.py'), '--check-decoder'], payload);
}

async function installModel(_stage, payload) {
  await fs.mkdir(payload);
  for (const file of lock.model.files) await downloadVerified(file, path.join(payload, file.name));
}

async function installCuda(stage, payload) {
  await fs.mkdir(payload);
  for (const archive of lock.cuda.archives) {
    const zipFile = path.join(stage, archive.name);
    const extracted = path.join(stage, `${archive.name}.d`);
    await downloadVerified(archive, zipFile);
    await extractZip(zipFile, extracted);
    for (const root of await fs.readdir(extracted, { withFileTypes: true })) {
      if (!root.isDirectory()) continue;
      const componentRoot = path.join(extracted, root.name);
      for (const entry of await fs.readdir(componentRoot, { withFileTypes: true })) {
        if (entry.isFile() && /^license/i.test(entry.name)) {
          await fs.copyFile(path.join(componentRoot, entry.name), path.join(payload, `${archive.name}.${entry.name}`));
        }
      }
      const bin = path.join(componentRoot, 'bin');
      for (const file of await fs.readdir(bin, { recursive: true, withFileTypes: true }).catch(() => [])) {
        if (file.isFile() && /^(cudart|cublas|cudnn).*\.dll$/i.test(file.name)) {
          await fs.copyFile(path.join(file.parentPath, file.name), path.join(payload, file.name));
        }
      }
    }
  }
  if (!await compatibleCudaDir(payload)) throw Error('NVIDIA archives did not contain the expected runtime DLLs.');
}

async function prepare(options, result) {
  const { voiceDir, device } = result;
  const root = await fs.realpath(voiceDir).catch(() => null);
  const runtime = path.join(voiceDir, lockedName('python', lock.runtime.version, lock.runtime));
  const bundleModel = path.join(voiceDir, `model-small-${lock.model.revision}`);
  const bundleCuda = path.join(voiceDir, lockedName('cuda', lock.cuda.version, lock.cuda));

  if (options['model-path']) {
    if (!await modelLooksUsable(options['model-path'])) throw Error('Explicit model folder is missing CTranslate2 model, configuration, tokenizer or vocabulary files.');
    result.modelPath = options['model-path'];
    result.modelSource = 'explicit';
  } else if (root && await ready(bundleModel, root) && await modelLooksUsable(bundleModel, root)) {
    result.modelPath = bundleModel;
    result.modelSource = 'managed';
  } else {
    result.modelPath = await findCachedModel();
    if (result.modelPath) result.modelSource = 'cache';
  }

  if (options['python-path']) {
    if (!await nonemptyFile(options['python-path']) || path.extname(options['python-path']).toLowerCase() !== '.exe') {
      throw Error('Explicit Python path must point to an existing .exe.');
    }
    result.pythonPath = options['python-path'];
  } else if (root && await ready(runtime, root) && await nonemptyFile(path.join(runtime, 'python.exe'), root)) {
    result.pythonPath = path.join(runtime, 'python.exe');
  }

  if (device === 'nvidia') {
    if (options['cuda-dll-dir']) {
      if (!await compatibleCudaDir(options['cuda-dll-dir'])) throw Error('Explicit CUDA directory must contain the CUDA 12 and cuDNN 9 DLLs.');
      result.cudaDllDir = options['cuda-dll-dir'];
    } else if (root && await ready(bundleCuda, root) && await compatibleCudaDir(bundleCuda, root)) {
      result.cudaDllDir = bundleCuda;
    } else {
      result.cudaDllDir = await findInstalledCuda();
    }
  }

  if (!result.pythonPath && options['download-runtime']) {
    await installComponent(voiceDir, runtime, installRuntime);
    result.pythonPath = path.join(runtime, 'python.exe');
  }
  if (!result.modelPath && options['download-model']) {
    await installComponent(voiceDir, bundleModel, installModel);
    result.modelPath = bundleModel;
    result.modelSource = 'managed';
  }
  if (device === 'nvidia' && !result.cudaDllDir && options['download-cuda']) {
    await installComponent(voiceDir, bundleCuda, installCuda);
    result.cudaDllDir = bundleCuda;
  }

  if (!result.pythonPath) result.missing.push('runtime');
  if (!result.modelPath) result.missing.push('model');
  if (device === 'nvidia' && !result.cudaDllDir) result.missing.push('cuda');
  if (result.missing.length) throw Error(`Missing local voice components: ${result.missing.join(', ')}. Supply valid paths or explicitly request downloads with prepare.`);

  if (options.command === 'smoke') {
    const args = ['-I', '-B', script('transcribe-faster-whisper.py'), '--smoke', result.modelPath, device === 'nvidia' ? 'cuda' : 'cpu'];
    if (result.cudaDllDir) args.push(result.cudaDllDir);
    await runLocal(result.pythonPath, args, path.dirname(result.pythonPath), result.cudaDllDir);
    result.smokePassed = true;
  }
}

async function main(args) {
  const result = { ok: false, device: null, voiceDir: null, modelPath: null, pythonPath: null, cudaDllDir: null, modelSource: null, error: null, missing: [], smokePassed: false };
  try {
    const options = parse(args);
    result.device = options.device;
    if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Voice pack supports Windows x64 only.');
    const localAppData = process.env.LOCALAPPDATA;
    if (!options['voice-dir'] && (!localAppData || !path.isAbsolute(localAppData))) throw Error('LOCALAPPDATA is unavailable; specify --voice-dir.');
    result.voiceDir = options['voice-dir'] || path.join(localAppData, 'CodexTelegramBridge', 'user-data', 'voice');
    await prepare(options, result);
    result.ok = true;
  } catch (error) {
    result.error = error.message;
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
