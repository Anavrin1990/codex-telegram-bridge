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
const REDIRECT_STATUS = [301, 302, 303, 307, 308];

function compareVersions(left: RegExpExecArray, right: RegExpExecArray): number {
  return left.slice(1).map((value, i) => Number(value) - Number(right[i + 1])).find(value => value !== 0) ?? 0;
}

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
    if (response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")) {
      await response.body?.cancel();
      return this.checkPublicRelease(current);
    }
    if (!response.ok) throw new Error(`GitHub update check failed (HTTP ${response.status}).`);
    const release = await response.json();
    const tag = release?.tag_name;
    const latest = typeof tag === "string" ? STABLE_VERSION.exec(tag) : null;
    if (!latest || release.draft !== false || release.prerelease !== false) return null;
    if (compareVersions(latest, current) <= 0) return null;
    const assetUrl = `${GITHUB}/download/${tag}/${RELEASE_INSTALLER}`;
    const asset = Array.isArray(release.assets) ? release.assets.find((item: any) => item?.name === RELEASE_INSTALLER) : null;
    const hash = typeof asset?.digest === "string" ? /^sha256:([a-f\d]{64})$/i.exec(asset.digest) : null;
    const download: VerifiedAsset | null = asset?.browser_download_url === assetUrl && hash
      && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_INSTALLER_BYTES
      ? { url: assetUrl, sha256: hash[1].toLowerCase(), size: asset.size }
      : null;
    return { version: latest.slice(1).join("."), page: `${GITHUB}/tag/${tag}`, download };
  }

  private async checkPublicRelease(current: RegExpExecArray): Promise<AvailableRelease | null> {
    // The unauthenticated JSON API has a shared per-IP budget. Public release pages do not use that budget.
    const signal = AbortSignal.timeout(15_000);
    const latestPage = `${GITHUB}/latest`;
    const response = await this.fetchResponse(latestPage, { method: "HEAD", redirect: "manual", signal });
    const pointer = response.headers.get("location");
    await response.body?.cancel();
    if (response.status === 404) return null;
    if (!REDIRECT_STATUS.includes(response.status) || !pointer) throw new Error("Could not verify the public GitHub release link.");
    const page = new URL(pointer, latestPage).href;
    const tag = page.startsWith(`${GITHUB}/tag/`) ? page.slice(`${GITHUB}/tag/`.length) : "";
    const latest = STABLE_VERSION.exec(tag);
    if (!latest) throw new Error("GitHub did not return an official stable release link.");
    if (compareVersions(latest, current) <= 0) return null;
    const url = `${GITHUB}/download/${tag}/${RELEASE_INSTALLER}`;
    let download: VerifiedAsset | null = null;
    try {
      const checksum = await this.fetchAsset(url + ".sha256", signal);
      const reader = checksum.body?.getReader();
      if (checksum.ok && reader) {
        const parts: Uint8Array[] = [];
        let size = 0;
        try {
          for (;;) {
            const part = await reader.read();
            if (part.done) break;
            size += part.value.length;
            if (size > 1024) throw new Error("Unexpected checksum size.");
            parts.push(part.value);
          }
        } finally { await reader.cancel().catch(() => {}); }
        const match = /^([a-f\d]{64})[ \t]+\*?CodexTelegramBridge-Setup-win-x64\.exe$/i.exec(Buffer.concat(parts).toString("utf8").trim());
        if (match) {
          const installer = await this.fetchAsset(url, signal, "HEAD");
          const bytes = Number(installer.headers.get("content-length"));
          if (installer.ok && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= MAX_INSTALLER_BYTES) {
            download = { url, sha256: match[1].toLowerCase(), size: bytes };
          }
        }
      }
    } catch {
      // Do not download if either the public checksum or the installer metadata could not be verified.
    }
    return { version: latest.slice(1).join("."), page, download };
  }

  private async fetchAsset(initial: string, signal: AbortSignal, method = "GET"): Promise<Response> {
    let url = initial;
    for (let count = 0; count < 4; count++) {
      const response = await this.fetchResponse(url, { method, redirect: "manual", signal });
      if (!REDIRECT_STATUS.includes(response.status)) return response;
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("GitHub returned an invalid download redirect.");
      const next = new URL(location, url);
      if (next.protocol !== "https:" || next.port || next.username || next.password || !REDIRECT_HOSTS.has(next.hostname)
        || (next.hostname === "github.com" && next.href !== initial)) {
        throw new Error("GitHub returned an untrusted download redirect.");
      }
      url = next.href;
    }
    throw new Error("Too many GitHub download redirects.");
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
      const response = await this.fetchAsset(asset.url, signal);
      if (!response.ok || !response.body) throw new Error("Could not download the release installer.");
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
      if (compareVersions(candidate, installed) > 0) continue;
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
