import path from "node:path";
import fs from "node:fs";
import os from "node:os";

interface CodexCliPathOptions {
  configuredPath?: string;
  codexHome?: string;
  localAppData?: string;
  searchPath?: string;
}

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function searchExecutable(name: string, searchPath = process.env.PATH ?? ""): string | undefined {
  for (const entry of searchPath.split(path.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(dir)) continue;
    const direct = path.join(dir, name);
    if (isFile(direct)) return direct;
    if (name.toLowerCase() === "codex.exe") {
      // Windows npm's .cmd shim is not passed to a shell. Use its native x64 CLI if present.
      const native = path.join(dir, "node_modules", "@openai", "codex", "node_modules", "@openai", "codex-win32-x64",
        "vendor", "x86_64-pc-windows-msvc", "codex", "codex.exe");
      if (isFile(native)) return native;
    }
  }
  return undefined;
}

export function hasCodexCliExecutable(options: CodexCliPathOptions): boolean {
  const file = resolveCodexCliPath(options);
  return path.isAbsolute(file) ? isFile(file) : Boolean(searchExecutable(file, options.searchPath));
}

export function resolveCodexCliPath(options: CodexCliPathOptions): string {
  const configured = options.configuredPath?.trim();
  const userProfile = process.env.USERPROFILE || os.homedir();
  const codexHome = options.codexHome || process.env.CODEX_HOME || path.join(userProfile, ".codex");
  const localAppData = options.localAppData || process.env.LOCALAPPDATA || path.join(userProfile, "AppData", "Local");
  const bin = path.join(localAppData, "OpenAI", "Codex", "bin");
  if (configured) {
    const relative = path.relative(bin, path.resolve(configured));
    // Only upgrade the desktop-managed executable; never override a custom CLI.
    if (!/^(?:[a-f0-9]{8,64}[\\/])?codex\.exe$/i.test(relative)) {
      return configured;
    }
  }
  try {
    const candidates = fs.readdirSync(bin, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^[a-f0-9]{8,64}$/i.test(entry.name))
      .flatMap((entry) => {
        const file = path.join(bin, entry.name, "codex.exe");
        try {
          const stat = fs.statSync(file);
          return stat.isFile() ? [{ file, modified: stat.mtimeMs }] : [];
        } catch {
          return [];
        }
      })
      .sort((a, b) => b.modified - a.modified || a.file.localeCompare(b.file));
    if (candidates[0]) return candidates[0].file;
    const legacy = path.join(bin, "codex.exe");
    if (fs.statSync(legacy).isFile()) return legacy;
  } catch {
    // Desktop may not be installed yet, or an update may be replacing its files.
  }
  return searchExecutable("codex.exe", options.searchPath) || configured || path.join(codexHome, ".sandbox-bin", "codex.exe");
}
