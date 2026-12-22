// Cold readback. Only GitHub is reachable through this transport, including redirects.
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { RUNTIME, verifyRelease } from "./lib/claude-release.mjs";
import { downloadAndHashFile } from "./probe-upstream.mjs";

export function githubOnly(fetchImpl = fetch) {
  const allowed = new Set(["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com", "raw.githubusercontent.com"]);
  return (url, init) => {
    const { protocol, host, username, password } = new URL(url);
    if (protocol !== "https:" || username || password || !allowed.has(host)) {
      throw new Error("Non-GitHub request blocked: " + host);
    }
    return fetchImpl(url, { ...init, redirect: "manual" });
  };
}

export async function verifyCatalog(catalog, dir, repo, versions, fetchImpl = fetch) {
  const items = catalog.apps.filter(e => e.id === RUNTIME);
  const selected = versions || [...new Set(items.map(t => t.version))];
  if (!selected.length) throw new Error("No runtime versions");
  for (const version of selected) {
    const group = items.filter(t => t.version === version);
    const targets = verifyRelease(group[0].claudeCodeRelease);
    if (targets.length !== group.length) throw new Error("Incomplete release");
    const folder = join(dir, version);
    for (const target of targets) {
      const item = group.find(t => t.platform === target.platform);
      const [source] = item?.sources || [];
      if (version !== target.version || item?.sha256 !== target.sha256 || item.sizeBytes !== target.sizeBytes ||
          item.kind !== target.kind || item.installerKind !== target.installerKind ||
          item.sources.length !== 1 || source.kind !== "mirror" ||
          !source.url.startsWith("https://github.com/" + repo + "/releases/download/" + RUNTIME + "-" + version + "/")) {
        throw new Error("Unexpected catalog entry " + target.platform);
      }
      verifyRelease(item.claudeCodeRelease, targets);
      const host = target.url.split("/").at(-2);
      const file = join(folder, host + ".zst");
      const downloaded = await downloadAndHashFile(source.url, file, {
        fetchImpl: githubOnly(fetchImpl), maxBytes: target.sizeBytes,
      });
      if (downloaded.sizeBytes !== target.sizeBytes || downloaded.sha256 !== target.sha256) {
        throw new Error("Mirror readback failed: " + host);
      }
      console.log("Verified GitHub-only download", version, host, downloaded.sizeBytes);
    }
    fs.writeFileSync(join(folder, "manifest.zst.json"), group[0].claudeCodeRelease.manifest);
    fs.writeFileSync(join(folder, "manifest.zst.json.raw-sig.json"), group[0].claudeCodeRelease.signature);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const repo = process.env.GITHUB_REPOSITORY;
  const local = process.argv.includes("--staged");
  if (!repo) throw new Error("Set GITHUB_REPOSITORY");
  let catalog, versions;
  if (local) {
    catalog = JSON.parse(fs.readFileSync("catalog/catalog.json", "utf8"));
    const changed = JSON.parse(fs.readFileSync("probe-result.json", "utf8")).changed;
    versions = [...new Set(changed.filter(t => t.id === RUNTIME).map(t => t.version))];
    if (!versions.length) process.exit(0);
  } else {
    const base = "https://raw.githubusercontent.com/" + repo + "/main/catalog/";
    const digest = await githubOnly()(base + "catalog.sha256");
    if (!digest.ok) throw new Error("Cannot read catalog digest");
    const file = "staging/readback/catalog.json";
    const { sha256 } = await downloadAndHashFile(base + "catalog.json", file, {
      fetchImpl: githubOnly(), maxBytes: 512 * 1024,
    });
    if (sha256 !== (await digest.text()).split(/\s+/)[0]) throw new Error("Catalog checksum mismatch");
    catalog = JSON.parse(fs.readFileSync(file, "utf8"));
  }
  await verifyCatalog(catalog, "staging/readback", repo, versions);
}
