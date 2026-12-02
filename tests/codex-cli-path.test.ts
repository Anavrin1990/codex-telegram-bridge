import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveCodexCliPath, hasCodexCliExecutable } from "../src/codex-cli-path";

test("managed CLI paths follow desktop updates, but custom paths remain explicit", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cli-path-"));
  try {
    const bin = path.join(root, "OpenAI", "Codex", "bin");
    const legacy = path.join(bin, "codex.exe");
    const old = path.join(bin, "1111111111111111", "codex.exe");
    const current = path.join(bin, "2222222222222222", "codex.exe");
    for (const file of [legacy, old, current]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "fixture");
    }
    fs.utimesSync(old, new Date(1000), new Date(1000));
    fs.utimesSync(current, new Date(2000), new Date(2000));
    const options = { codexHome: path.join(root, ".codex"), localAppData: root };
    assert.equal(resolveCodexCliPath({ ...options, configuredPath: legacy }), current);
    assert.equal(resolveCodexCliPath({ ...options, configuredPath: old }), current);
    assert.equal(resolveCodexCliPath(options), current);
    const custom = path.join(root, "custom", "codex.exe");
    assert.equal(resolveCodexCliPath({ ...options, configuredPath: custom }), custom);
    // An update removes the executable named in the old environment.
    fs.unlinkSync(old);
    assert.equal(resolveCodexCliPath({ ...options, configuredPath: old }), current);
    fs.unlinkSync(current);
    assert.equal(resolveCodexCliPath({ ...options, configuredPath: legacy }), legacy);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("CLI resolution retains the sandbox fallback when no desktop installation exists", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-cli-fallback-"));
  try {
    const codexHome = path.join(root, ".codex");
    assert.equal(resolveCodexCliPath({ codexHome, localAppData: root, searchPath: "" }), path.join(codexHome, ".sandbox-bin", "codex.exe"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a native standalone Codex CLI on PATH is available without Codex Desktop", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-native-cli-"));
  try {
    const cli = path.join(root, "codex.exe");
    fs.writeFileSync(cli, "fixture");
    const options = { codexHome: path.join(root, ".codex"), localAppData: root, searchPath: root };
    assert.equal(resolveCodexCliPath(options), cli);
    assert.equal(hasCodexCliExecutable(options), true);
    fs.unlinkSync(cli);
    assert.equal(hasCodexCliExecutable(options), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
