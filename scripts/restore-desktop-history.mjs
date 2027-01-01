// SPDX-License-Identifier: AGPL-3.0-only
// Recover a short desktop window only from the intersection of previously
// published mirror receipts and immutable assets still present on GitHub.
import { execFileSync } from "node:child_process";
import { archiveEntry, DESKTOP_LIMIT, slotOf, stableHistory } from "./lib/desktop-history.mjs";
import { compareVersions, isStableVersion } from "./lib/client-version.mjs";
import { checkInspection } from "./lib/desktop-archive.mjs";
import { buildCanonicalArtifactNames } from "./probe-upstream.mjs";

const stateFile = "state/manifest-state.json";
const git = args => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 * 1024 ** 2, windowsHide: true });

function* pastStates() {
  const commits = git(["log", "--first-parent", "-n", "100", "--format=%H", "--", stateFile]);
  for (const sha of commits.trim().split(/\s+/).filter(Boolean)) {
    yield JSON.parse(git(["show", sha + ":" + stateFile]));
  }
}

async function releaseIndex(repository) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid mirror repository");
  const releases = [];
  for (let page = 1; page <= 5; page++) {
    const response = await fetch("https://api.github.com/repos/" + repository +
      "/releases?per_page=100&page=" + page, { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error("Cannot verify archived desktop assets: HTTP " + response.status);
    const rows = await response.json();
    if (!Array.isArray(rows)) throw new Error("Invalid release index");
    releases.push(...rows);
    if (rows.length < 100) break;
  }
  return releases;
}

function matches(target, current, row, assets, repository) {
  if (!row || row.id !== target.id || row.platform !== target.platform || row.kind !== "desktop" ||
      row.installerKind !== target.installerKind || !isStableVersion(row.version) ||
      compareVersions(row.appVersion ?? row.version, current.appVersion ?? current.version) !== -1 ||
      !Number.isSafeInteger(row.sizeBytes) || row.sizeBytes <= 0 || !/^[a-f0-9]{64}$/.test(row.sha256)) return false;
  // Historical Store aliases are unsafe unless the actual MSIX was inspected.
  try { checkInspection(row); } catch { return false; }
  const base = buildCanonicalArtifactNames(target, row.version, row.upstreamUrl);
  if (base.releaseTag !== row.releaseTag || base.fileName !== row.fileName || base.objectKey !== row.objectKey) return false;
  const url = "https://github.com/" + repository + "/releases/download/" + row.releaseTag + "/" + row.fileName;
  const asset = assets.get(url);
  return asset?.state === "uploaded" && asset.name === row.fileName &&
    asset.size === row.sizeBytes && asset.digest === "sha256:" + row.sha256;
}

export async function restoreDesktopHistory(state, config, {
  repository, filterId, readReleases = releaseIndex, readHistory = pastStates,
}) {
  const limit = config.desktopVersionLimit ?? DESKTOP_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > DESKTOP_LIMIT) throw new Error("Invalid desktopVersionLimit");
  const missing = new Map();
  for (const target of config.targets) {
    if (target.kind !== "desktop" || target.enabled === false || (filterId && target.id !== filterId)) continue;
    const key = slotOf(target);
    const current = state.entries[key];
    if (!current) continue;
    const ranked = stableHistory([current, ...(state.history?.[key] ?? [])], limit);
    if (ranked.length < limit) missing.set(key, { target, current, ranked });
  }
  if (!missing.size || !repository) return state;
  const assets = new Map();
  for (const release of await readReleases(repository)) {
    if (release.draft !== false || release.prerelease !== false) continue;
    for (const asset of release.assets) {
      if (asset.browser_download_url === "https://github.com/" + repository +
          "/releases/download/" + release.tag_name + "/" + asset.name) assets.set(asset.browser_download_url, asset);
    }
  }
  const history = { ...state.history };
  for (const prior of readHistory()) {
    for (const [key, group] of missing) {
      const { current, target, ranked } = group;
      for (const row of [prior.entries?.[key], ...(prior.history?.[key] ?? [])]) {
        if (!row || group.ranked.some(item => item.sha256 === row.sha256) ||
            !matches(target, current, row, assets, repository)) continue;
        const { runtimeVersion, runtimeForSha256, ...archived } = archiveEntry(row);
        group.ranked = stableHistory([...group.ranked, archived], limit);
        if (group.ranked[0] !== current) throw new Error("Cannot replace active desktop during backfill: " + key);
      }
      if (group.ranked.length > ranked.length) {
        history[key] = group.ranked.slice(1).map(archiveEntry);
        console.log("Restored", key, group.ranked.length, "stable versions including current");
      }
      if (group.ranked.length === limit) missing.delete(key);
    }
    if (!missing.size) break;
  }
  return { ...state, history };
}
