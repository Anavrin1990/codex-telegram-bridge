import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const RELEASE_REPOSITORY = "Anavrin1990/codex-telegram-bridge";
export const RELEASE_INSTALLER = "CodexTelegramBridge-Setup-win-x64.exe";
const MAX_INSTALLER_BYTES = 300 * 1024 * 1024;
const STABLE_VERSION = /^v?(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/;
const GITHUB = `https://github.com/${RELEASE_REPOSITORY}/releases`;
const RELEASE_API = `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`;
const REDIRECT_HOSTS = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]);

interface VerifiedAsset { url: string; sha256: string; size: number }
export interface AvailableRelease { version: string; page: string; download: VerifiedAsset | null }

export class ReleaseUpdater {
  constructor(private readonly fetchResponse: typeof fetch = fetch) {}

  async check(currentVersion: string): Promise<AvailableRelease | null> {
    const current = STABLE_VERSION.exec(currentVersion);
    if (!current) throw new Error("The installed version is not a stable version.");
    const response = await this.fetchResponse(RELEASE_API, {
      headers: { accept: "application/vnd.github+json" }, redirect: "error", signal: AbortSignal.timeout(10_000)
    });
    if (response.status === 404) return null; // No published stable release yet.
    if (!response.ok) throw new Error(`GitHub update check failed (HTTP ${response.status}).`);
    const release = await response.json();
    const tag = release?.tag_name;
    const latest = typeof tag === "string" ? STABLE_VERSION.exec(tag) : null;
    if (!latest || release.draft !== false || release.prerelease !== false) return null;
    const difference = latest.slice(1).map((value, i) => Number(value) - Number(current[i + 1])).find(n => n !== 0) ?? 0;
    if (difference <= 0) return null;
    const assetUrl = `${GITHUB}/download/${tag}/${RELEASE_INSTALLER}`;
    const asset = Array.isArray(release.assets) ? release.assets.find((item: any) => item?.name === RELEASE_INSTALLER) : null;
    const hash = typeof asset?.digest === "string" ? /^sha256:([a-f\d]{64})$/i.exec(asset.digest) : null;
    const download: VerifiedAsset | null = asset?.browser_download_url === assetUrl && hash
      && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_INSTALLER_BYTES
      ? { url: assetUrl, sha256: hash[1].toLowerCase(), size: asset.size }
      : null;
    return { version: latest.slice(1).join("."), page: `${GITHUB}/tag/${tag}`, download };
  }

  async download(release: AvailableRelease, directory: string): Promise<string> {
    const asset = release.download;
    const stable = STABLE_VERSION.exec(release.version);
    if (!asset || !stable || release.version.startsWith("v") || !/^[a-f\d]{64}$/.test(asset.sha256)
      || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > MAX_INSTALLER_BYTES
      || ![`${GITHUB}/download/v${release.version}/${RELEASE_INSTALLER}`, `${GITHUB}/download/${release.version}/${RELEASE_INSTALLER}`].includes(asset.url)) {
      throw new Error("No verified installer is available for this release.");
    }
    await fs.mkdir(directory, { recursive: true });
    const folder = await fs.mkdtemp(path.join(directory, `bridge-${release.version}-`));
    const partial = path.join(folder, "setup.partial");
    const finalPath = path.join(folder, RELEASE_INSTALLER);
    const signal = AbortSignal.timeout(240_000);
    let success = false;
    try {
      let url = asset.url;
      let response: Response | undefined;
      for (let count = 0; count < 4; count++) {
        response = await this.fetchResponse(url, { redirect: "manual", signal });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const location = response.headers.get("location");
        await response.body?.cancel();
        if (!location) throw new Error("GitHub returned an invalid download redirect.");
        const next = new URL(location, url);
        if (next.protocol !== "https:" || next.port || next.username || next.password || !REDIRECT_HOSTS.has(next.hostname)) {
          throw new Error("GitHub returned an untrusted download redirect.");
        }
        url = next.href;
      }
      if (!response?.ok || !response.body) throw new Error("Could not download the release installer.");
      const handle = await fs.open(partial, "wx");
      const reader = response.body.getReader();
      const hash = createHash("sha256");
      let bytes = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.length;
          if (bytes > asset.size) throw new Error("Installer size does not match the release.");
          hash.update(part.value);
          await handle.writeFile(part.value);
        }
        if (bytes !== asset.size) throw new Error("Installer size does not match the release.");
        if (hash.digest("hex") !== asset.sha256) throw new Error("Installer checksum does not match the release.");
      } finally {
        await reader.cancel().catch(() => {});
        await handle.close();
      }
      await fs.rename(partial, finalPath);
      success = true;
      return finalPath;
    } finally {
      if (!success) {
        await fs.unlink(partial).catch(() => {});
        await fs.rmdir(folder).catch(() => {});
      }
    }
  }

  async cleanup(directory: string, installedVersion: string): Promise<void> {
    const installed = STABLE_VERSION.exec(installedVersion);
    if (!installed) return;
    const root = await fs.lstat(directory).catch(() => null);
    if (!root?.isDirectory() || root.isSymbolicLink()) return;
    const folders = await fs.readdir(directory, { withFileTypes: true });
    for (const folder of folders) {
      const match = /^bridge-([\d.]+)-[a-z\d]{6}$/i.exec(folder.name);
      const candidate = match && STABLE_VERSION.exec(match[1]);
      if (!candidate || !folder.isDirectory() || folder.isSymbolicLink()) continue;
      const versionDiff = candidate.slice(1).map((component, i) => Number(component) - Number(installed[i + 1])).find(n => n !== 0) ?? 0;
      if (versionDiff > 0) continue;
      const child = path.join(directory, folder.name);
      const files = await fs.readdir(child, { withFileTypes: true }).catch(() => []);
      if (files.length !== 1 || files[0].name !== RELEASE_INSTALLER || !files[0].isFile() || files[0].isSymbolicLink()) continue;
      // Only known completed installer downloads for an already-installed version.
      await fs.unlink(path.join(child, RELEASE_INSTALLER)).catch(() => {});
      await fs.rmdir(child).catch(() => {});
    }
  }
}

async function main(command: string | undefined, approvedVersion: string | undefined): Promise<void> {
  const root = path.join(__dirname, "..");
  const { version } = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
  const updater = new ReleaseUpdater();
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const directory = path.join(base, "CodexTelegramBridge", "user-data", "updates");
  if (command === "cleanup") {
    await updater.cleanup(directory, version);
    console.log("{}");
    return;
  }
  if (command !== "check" && command !== "download") throw new Error("Expected check or download.");
  const release = await updater.check(version);
  if (command === "check") {
    console.log(JSON.stringify({ version, release }));
    return;
  }
  if (!release || approvedVersion !== release.version) throw new Error("The available version changed; check again.");
  const installerPath = await updater.download(release, directory);
  console.log(JSON.stringify({ installerPath }));
}

if (require.main === module) {
  void main(process.argv[2], process.argv[3]).catch(error => {
    // Avoid leaking URLs from fetch or process state.
    if (error instanceof TypeError) console.error("The GitHub release server is unavailable.");
    else console.error(error instanceof Error ? error.message : "Update check failed.");
    process.exitCode = 1;
  });
}
