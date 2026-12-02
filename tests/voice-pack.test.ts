import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const cli = path.resolve('scripts/voice-pack.mjs');

function scope(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-voice-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const voiceDir = path.join(root, 'voice');
  const env = { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: path.join(root, 'local'), ProgramFiles: path.join(root, 'programs'), HF_HUB_CACHE: path.join(root, 'elsewhere') };
  const run = (...args: string[]) => {
    const proc = spawnSync(process.execPath, [cli, ...args, '--voice-dir', voiceDir], { env, encoding: 'utf8', timeout: 10000 });
    assert.ok(proc.stdout, proc.stderr);
    return { status: proc.status, result: JSON.parse(proc.stdout) };
  };
  return { home, root, voiceDir, env, run };
}

function model(dir: string, vocabulary = 'vocabulary.txt') {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['model.bin', 'config.json', 'tokenizer.json', vocabulary]) fs.writeFileSync(path.join(dir, name), '{}');
  return dir;
}

test('probe recognizes an official cached model in place without creating the voice directory', (t) => {
  const { home, voiceDir, run } = scope(t);
  const cached = model(path.join(home, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots', 'c'.repeat(40)));
  const { status, result } = run('probe', '--device', 'cpu');
  assert.equal(status, 1);
  // Windows can spell one directory differently even after realpath (e.g. an 8.3 temp path).
  const cachedId = fs.statSync(cached, { bigint: true });
  const probedId = fs.statSync(result.modelPath, { bigint: true });
  assert.ok(probedId.isDirectory());
  assert.deepEqual([probedId.dev, probedId.ino], [cachedId.dev, cachedId.ino]);
  assert.equal(result.modelSource, 'cache');
  assert.deepEqual(result.missing, ['runtime']);
  assert.equal(fs.existsSync(voiceDir), false);
});

test('prepare without flags does not install anything or search arbitrary model directories', (t) => {
  const { home, voiceDir, env, run } = scope(t);
  model(path.join(env.HF_HUB_CACHE, 'models--Systran--faster-whisper-small', 'snapshots', 'a'.repeat(40)));
  model(path.join(home, '.cache', 'huggingface', 'hub', 'models--untrusted--faster-whisper-small', 'snapshots', 'a'.repeat(40)));
  const { status, result } = run('prepare', '--device', 'cpu');
  assert.equal(status, 1);
  assert.equal(result.modelPath, null);
  assert.deepEqual(result.missing, ['runtime', 'model']);
  assert.equal(fs.existsSync(voiceDir), false);
});

test('explicit model path wins and accepts vocabulary.json', (t) => {
  const { root, home, run } = scope(t);
  model(path.join(home, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots', 'a'.repeat(40)));
  const explicit = model(path.join(root, 'my-model'), 'vocabulary.json');
  const { result } = run('prepare', '--device', 'cpu', '--model-path', explicit, '--download-model');
  assert.equal(result.modelPath, explicit);
  assert.equal(result.modelSource, 'explicit');
  assert.deepEqual(result.missing, ['runtime']);
});

test('incomplete explicit model is an error instead of silently using a cache or downloading', (t) => {
  const { root, home, voiceDir, run } = scope(t);
  model(path.join(home, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots', 'a'.repeat(40)));
  const { result } = run('prepare', '--device', 'cpu', '--model-path', path.join(root, 'missing'), '--download-model');
  assert.match(result.error, /explicit.*model/i);
  assert.equal(fs.existsSync(voiceDir), false);
});

test('auto-detection rejects a Hugging Face snapshot linked outside the cache root', (t) => {
  const { root, home, run } = scope(t);
  const repo = path.join(home, '.cache', 'huggingface', 'hub', 'models--Systran--faster-whisper-small', 'snapshots');
  fs.mkdirSync(repo, { recursive: true });
  try {
    fs.symlinkSync(model(path.join(root, 'outside')), path.join(repo, 'a'.repeat(40)), process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('Environment blocks creating junctions; run outside the restricted sandbox.');
    return;
  }
  assert.equal(run('probe', '--device', 'cpu').result.modelPath, null);
});

test('NVIDIA requests require CUDA DLLs and never report CPU as usable NVIDIA', (t) => {
  const { root, run } = scope(t);
  const explicit = model(path.join(root, 'my-model'));
  const python = path.join(root, 'python.exe');
  fs.writeFileSync(python, 'unexecuted');
  const { status, result } = run('probe', '--device', 'nvidia', '--model-path', explicit, '--python-path', python);
  assert.equal(status, 1);
  assert.equal(result.device, 'nvidia');
  assert.equal(result.cudaDllDir, null);
  assert.deepEqual(result.missing, ['cuda']);
});

test('smoke does not report success merely because model paths and Python executable exist', (t) => {
  const { root, run } = scope(t);
  const args = ['--device', 'cpu', '--model-path', model(path.join(root, 'my-model')), '--python-path', process.execPath];
  assert.equal(run('probe', ...args).result.ok, true);
  const { status, result } = run('smoke', ...args);
  assert.equal(status, 1);
  assert.equal(result.smokePassed, false);
});

test('probe and smoke reject download flags before any write', (t) => {
  const { voiceDir, run } = scope(t);
  for (const cmd of ['probe', 'smoke']) {
    assert.match(run(cmd, '--device', 'cpu', '--download-model').result.error, /only.*prepare/i);
    assert.equal(fs.existsSync(voiceDir), false);
  }
});

test('download rejects a substituted payload and removes the partial file', async (t) => {
  const { root } = scope(t);
  const { downloadVerified } = await import('../scripts/voice-pack.mjs');
  const file = path.join(root, 'candidate.zip');
  const pkg = { name: 'candidate.zip', url: 'https://www.python.org/fake.zip', sha256: '1'.repeat(64), size: 3 };
  await assert.rejects(downloadVerified(pkg, file, async () => new Response('bad')), /SHA-256/i);
  assert.equal(fs.existsSync(file), false);
});

test('download rejects redirects to other hosts', async (t) => {
  const { root } = scope(t);
  const { downloadVerified } = await import('../scripts/voice-pack.mjs');
  const pkg = { name: 'candidate.zip', url: 'https://www.python.org/fake.zip', sha256: '1'.repeat(64), size: 3 };
  await assert.rejects(downloadVerified(pkg, path.join(root, 'file'), async () => Response.redirect('https://example.com/candidate.zip')), /untrusted/i);
});
