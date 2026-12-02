import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const installer = path.resolve('scripts/install-agent-skill.mjs');
const shippedSkill = path.resolve('skills/telegram-bridge/SKILL.md');

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-bridge-skill-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'legacy-codex') };
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [installer, ...args], { env, encoding: 'utf8', timeout: 10000 });
    assert.ok(result.stdout, result.stderr);
    return { exitCode: result.status, ...JSON.parse(result.stdout) };
  };
  return { root, run };
}

test('preview resolves the documented Codex personal skill path without writing', (t) => {
  const { root, run } = fixture(t);
  const expected = path.join(root, '.agents', 'skills', 'telegram-bridge', 'SKILL.md');
  assert.deepEqual(run('preview', '--client', 'codex'), { exitCode: 0, ok: true, client: 'codex', path: expected, status: 'available', error: null });
  assert.equal(run('preview').path, expected);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('install is explicit and copies the portable skill without modification', (t) => {
  const { root, run } = fixture(t);
  assert.equal(run('--client', 'codex').exitCode, 1);
  assert.deepEqual(fs.readdirSync(root), []);
  const operation = run('install', '--client', 'codex');
  assert.equal(operation.exitCode, 0);
  assert.equal(operation.status, 'installed');
  assert.deepEqual(fs.readFileSync(operation.path), fs.readFileSync(shippedSkill));
  assert.equal(run('install', '--client', 'codex').status, 'already-installed');
});

test('custom skills root takes precedence and relative overrides are rejected', (t) => {
  const { root, run } = fixture(t);
  const target = path.join(root, 'other profile', 'skills');
  assert.equal(run('install', '--client', 'codex', '--skills-dir', 'other-profile').exitCode, 1);
  assert.equal(run('install', '--client', 'codex', '--skills-dir', target).path, path.join(target, 'telegram-bridge', 'SKILL.md'));
  assert.equal(fs.existsSync(path.join(root, '.agents')), false);
});

test('unsupported clients cannot install a skill', (t) => {
  const { root, run } = fixture(t);
  assert.equal(run('install', '--client', 'unsupported', '--skills-dir', path.join(root, 'skills')).exitCode, 1);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('customized or incomplete same-name folders are left untouched', (t) => {
  const { root, run } = fixture(t);
  const dir = path.join(root, '.agents', 'skills', 'telegram-bridge');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(run('install', '--client', 'codex').status, 'conflict');
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, 'my custom skill');
  assert.equal(run('preview', '--client', 'codex').status, 'conflict');
  const operation = run('install', '--client', 'codex');
  assert.equal(operation.exitCode, 1);
  assert.equal(operation.status, 'conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), 'my custom skill');
});

test('an existing skill folder symlink is reported as a conflict', (t) => {
  const { root, run } = fixture(t);
  const linked = path.join(root, '.agents', 'skills', 'telegram-bridge');
  const original = path.join(root, 'existing');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.mkdirSync(original);
  fs.copyFileSync(shippedSkill, path.join(original, 'SKILL.md'));
  try {
    fs.symlinkSync(original, linked, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('Sandbox does not allow junctions; verify outside the sandbox.');
    return;
  }
  assert.equal(run('install', '--client', 'codex').status, 'conflict');
});
