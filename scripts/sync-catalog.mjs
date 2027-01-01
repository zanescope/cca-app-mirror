// Transaction per application. Publish the resulting catalog only after asset checks.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { downloadAndHashFile, runProbeCycle } from "./probe-upstream.mjs";
import { inspectDesktop } from "./lib/desktop-archive.mjs";
import { restoreDesktopHistory } from "./restore-desktop-history.mjs";
import { fetchRelease, verifyRelease, RUNTIME } from "./lib/claude-release.mjs";

const DESKTOP = "claude-desktop";
const slot = target => [RUNTIME, target.version, target.platform].join(":");

export async function syncRuntime(result, options) {
  const { outDir, fetchImpl = fetch, inspect = inspectDesktop } = options;
  const entries = result.state.entries;
  const desktops = Object.values(entries).filter(e => e.id === DESKTOP);
  if (!desktops.length) throw new Error("No Claude Desktop packages to inspect");
  const inspected = new Map();
  const active = new Map();
  const local = new Map(result.changed.map(e => [e.sha256, e.localPath]));
  for (const desktop of desktops) {
    // A changed package has no binding, even for a same-version repack.
    const saved = entries[[RUNTIME, desktop.runtimeVersion, desktop.platform].join(":")];
    let targets = inspected.get(desktop.sha256);
    if (!targets && saved && desktop.runtimeForSha256 === desktop.sha256) {
      targets = verifyRelease(saved.claudeCodeRelease);
      if (targets[0].version !== desktop.runtimeVersion) throw new Error("Invalid runtime binding");
    }
    if (!targets) {
      let file = local.get(desktop.sha256);
      if (!file) {
        // Bootstrap an already published desktop without replacing it.
        file = path.resolve(outDir, desktop.sha256 + path.extname(desktop.fileName));
        const copy = await downloadAndHashFile(desktop.upstreamUrl, file, {
          fetchImpl, maxBytes: desktop.sizeBytes,
        });
        if (copy.sha256 !== desktop.sha256 || copy.sizeBytes !== desktop.sizeBytes) {
          throw new Error("Desktop bootstrap digest mismatch");
        }
      }
      targets = inspect(file);
    }
    inspected.set(desktop.sha256, targets);
    const version = targets[0].version;
    let release = active.get(version);
    if (!release) {
      release = entries[slot(targets[0])]?.claudeCodeRelease || await fetchRelease(targets, fetchImpl);
      active.set(version, release);
    }
    verifyRelease(release, targets);
    desktop.runtimeForSha256 = desktop.sha256;
    desktop.runtimeVersion = version;
  }

  for (const [version, claudeCodeRelease] of active) {
    const targets = verifyRelease(claudeCodeRelease).map(t => {
      const slotKey = slot(t);
      const existing = entries[slotKey];
      if (existing && (existing.sha256 !== t.sha256 || existing.sizeBytes !== t.sizeBytes)) {
        throw new Error("Refusing to replace published runtime " + slotKey);
      }
      return { ...t, slotKey, claudeCodeRelease };
    });
    if (targets.every(t => entries[t.slotKey]?.claudeCodeRelease)) continue;
    const batch = await runProbeCycle({ config: { targets }, previousState: result.state, outDir, fetchImpl });
    Object.assign(entries, batch.state.entries);
    result.changed.push(...batch.changed);
    console.error("Verified runtime", version, batch.changed.length, "new assets");
  }

  // Bound the manifest (manager limit 512 KiB). Releases themselves remain available.
  const runtime = Object.entries(entries).filter(([, e]) => e.id === RUNTIME);
  const recent = new Set(runtime.sort((a,b) => b[1].syncedAt.localeCompare(a[1].syncedAt)).map(([,e]) => e.version));
  const keep = new Set([...active.keys(), ...[...recent].filter(v => !active.has(v)).slice(0, 3)]);
  for (const [key, entry] of runtime) if (!keep.has(entry.version)) delete entries[key];
}

export async function sync({ config, previousState, filterId, ...options }) {
  const ids = new Set(config.targets.map(t => t.id));
  if (filterId && filterId !== RUNTIME && !ids.has(filterId)) throw new Error("Unknown application filter");
  const changed = [], failures = [], skipped = [];
  let state = previousState;
  for (const id of filterId ? [filterId] : ids) {
    try {
      const result = await runProbeCycle({
        ...options, config, previousState: structuredClone(state), filterId: id,
      });
      if (id === DESKTOP || id === RUNTIME) await syncRuntime(result, options);
      state = result.state;
      changed.push(...result.changed);
      skipped.push(...result.skipped);
    } catch (err) {
      if (filterId) throw err;
      failures.push(id);
      options.onFailure?.(id, err);
    }
  }
  return { state, changed, skipped, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
  const file = "state/manifest-state.json";
  const previousState = read(file);
  const config = read("upstream-sources.json");
  const { state: probed, changed, skipped, failures } = await sync({
    config, previousState,
    onFailure(id, err) { console.error("::error::" + id + " retained its previous catalog: " + err.message); },
    filterId: process.env.FILTER_ID, outDir: path.resolve("staging/downloads"),
  });
  const state = await restoreDesktopHistory(probed, config, {
    repository: process.env.GITHUB_REPOSITORY, filterId: process.env.FILTER_ID,
  });
  const dirty = JSON.stringify(previousState.entries) !== JSON.stringify(state.entries)
    || JSON.stringify(previousState.history ?? {}) !== JSON.stringify(state.history ?? {});
  if (dirty) fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
  fs.writeFileSync("probe-result.json", JSON.stringify({ changed, failures }));
  for (const item of skipped) console.error("Skipped", item);
  for (const {id, platform, version, sha256} of changed) console.log(id, platform, version, sha256);
  console.log(changed.length, "new assets");
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT,
      "changed=" + changed.length + "\ndirty=" + dirty + "\nfailed=" + failures.length + "\n");
  }
}
