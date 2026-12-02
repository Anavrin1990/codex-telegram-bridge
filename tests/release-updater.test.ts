import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ReleaseUpdater, RELEASE_REPOSITORY, RELEASE_INSTALLER } from "../src/release-updater";

const asset = Buffer.from("stand-in for the installer");
const digest = `sha256:${createHash("sha256").update(asset).digest("hex")}`;
const releaseUrl = `https://github.com/${RELEASE_REPOSITORY}/releases/tag/v1.1.0`;
const assetUrl = `https://github.com/${RELEASE_REPOSITORY}/releases/download/v1.1.0/${RELEASE_INSTALLER}`;
function release(patch: Record<string, unknown> = {}) {
  return { tag_name: "v1.1.0", html_url: releaseUrl, draft: false, prerelease: false,
    assets: [{ name: RELEASE_INSTALLER, browser_download_url: assetUrl, digest, size: asset.length, ...patch }] };
}

test("checking reports a newer stable release without fetching its installer", async () => {
  const seen: string[] = [];
  const updater = new ReleaseUpdater(async url => { seen.push(String(url)); return Response.json(release()); });
  assert.equal((await updater.check("1.0.0"))?.version, "1.1.0");
  assert.equal(await updater.check("1.1.0"), null);
  assert.equal(await updater.check("1.2.0"), null);
  assert.deepEqual(seen, Array(3).fill(`https://api.github.com/repos/${RELEASE_REPOSITORY}/releases/latest`));
});

test("updater never accepts a download from a different repository or without a SHA-256 digest", async () => {
  for (const patch of [{ browser_download_url: "https://example.test/setup.exe" }, { digest: null }]) {
    const updater = new ReleaseUpdater(async () => Response.json(release(patch)));
    assert.equal((await updater.check("1.0.0"))?.download, null);
  }
});

test("public API rate limits fall back to the official GitHub release and checksum without fetching the executable", async () => {
  const calls: string[] = [];
  const updater = new ReleaseUpdater(async (url, options) => {
    const address = String(url);
    const method = options?.method ?? "GET";
    calls.push(`${method} ${address}`);
    if (address.startsWith("https://api.github.com/")) return new Response(null, { status: 403, headers: { "X-RateLimit-Remaining": "0" } });
    if (address === `https://github.com/${RELEASE_REPOSITORY}/releases/latest`) {
      return new Response(null, { status: 302, headers: { location: releaseUrl } });
    }
    if (address === assetUrl + ".sha256") return new Response(`${digest.slice(7)}  ${RELEASE_INSTALLER}\n`);
    if (address === assetUrl && method === "HEAD") return new Response(null, { headers: { "content-length": String(asset.length) } });
    throw new Error("unexpected download");
  });
  assert.deepEqual((await updater.check("1.0.0"))?.download, { url: assetUrl, sha256: digest.slice(7), size: asset.length });
  assert.ok(!calls.includes("GET " + assetUrl));
});

test("public fallback rejects a different fork and refuses unchecked checksum redirects", async () => {
  const calls: string[] = [];
  let target = releaseUrl.replace(RELEASE_REPOSITORY, "attacker/bridge");
  let redirect = "https://example.test/checksum";
  const latestUrl = `https://github.com/${RELEASE_REPOSITORY}/releases/latest`;
  const updater = new ReleaseUpdater(async url => {
    const address = String(url);
    calls.push(address);
    if (address.startsWith("https://api.github.com/")) return new Response(null, { status: 429 });
    if (address === latestUrl) return new Response(null, { status: 302, headers: { location: target } });
    return new Response(null, { status: 302, headers: { location: redirect } });
  });
  await assert.rejects(updater.check("1.0.0"), /official stable release/);
  assert.equal(calls.length, 2);
  target = releaseUrl;
  assert.equal((await updater.check("1.0.0"))?.download, null);
  assert.equal(calls.at(-1), assetUrl + ".sha256");
  redirect = (assetUrl + ".sha256").replace(RELEASE_REPOSITORY, "attacker/bridge");
  assert.equal((await updater.check("1.0.0"))?.download, null);
  assert.equal(calls.at(-1), assetUrl + ".sha256");
});

test("explicit download leaves only a verified installer, and discards corrupt or length-mismatched data", async context => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "bridge-updater-"));
  context.after(() => fs.rm(folder, { recursive: true, force: true }));
  let payload = Buffer.from(asset);
  const updater = new ReleaseUpdater(async url => {
    return String(url) === assetUrl ? new Response(payload) : Response.json(release());
  });
  const candidate = (await updater.check("1.0.0"))!;
  payload[0] ^= 1;
  await assert.rejects(updater.download(candidate, folder), /checksum/i);
  await assert.rejects(fs.stat(path.join(folder, RELEASE_INSTALLER)), { code: "ENOENT" });
  payload = Buffer.concat([asset, asset]);
  await assert.rejects(updater.download(candidate, folder), /size/i);
  payload = asset;
  const saved = await updater.download(candidate, folder);
  assert.deepEqual(await fs.readFile(saved), asset);
  assert.deepEqual(await fs.readdir(path.dirname(saved)), [RELEASE_INSTALLER]);
  const cleanup = async (version: string) => updater.cleanup(folder, version);
  const other = path.join(folder, "bridge-1.1.0-notours");
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, "keep.txt"), "keep");
  await cleanup("1.0.0");
  await fs.stat(saved);
  await cleanup("1.1.0");
  await assert.rejects(fs.stat(saved), { code: "ENOENT" });
  await fs.stat(path.join(other, "keep.txt"));
});
