import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildCanonicalArtifactNames } from "../scripts/probe-upstream.mjs";
import { buildCatalogArtifacts } from "../scripts/lib/catalog.mjs";
import { restoreDesktopHistory } from "../scripts/restore-desktop-history.mjs";

const repository = "owner/mirror";
const sha = input => createHash("sha256").update(input).digest("hex");
const targets = ["alpha", "beta", "gamma"].map(id => ({
  id: id + "-desktop", kind: "desktop", installerKind: "native-installer",
  platform: "windows-x64", fileNameTemplate: "{id}-{version}-{platform}.exe",
}));
const config = { targets, desktopVersionLimit: 5 };
const key = t => t.id + ":" + t.platform;
const record = (target, version, digest = sha(target.id + version)) => ({
  id: target.id, kind: target.kind, installerKind: target.installerKind, platform: target.platform,
  version, sha256: digest, sizeBytes: 1024, upstreamUrl: "https://example.org/rolling",
  ...buildCanonicalArtifactNames(target, version, target.url),
});
function receipt(version) {
  return { entries: Object.fromEntries(targets.map(t => [key(t), record(t, version)])) };
}
function release(row) {
  return { tag_name: row.releaseTag, draft: false, prerelease: false, assets: [{
    name: row.fileName, state: "uploaded", size: row.sizeBytes, digest: "sha256:" + row.sha256,
    browser_download_url: "https://github.com/" + repository + "/releases/download/" + row.releaseTag + "/" + row.fileName,
  }] };
}
const unavailable = () => assert.fail("no extra history request for complete windows");

test("one archive pass recovers all desktops; full histories require no listing or git access", async () => {
  const prior = ["2.9", "2.8", "2.7", "2.6", "2.5"].map(receipt);
  const state = receipt("2.10");
  const before = structuredClone(state);
  let requests = 0;
  const restored = await restoreDesktopHistory(state, config, {
    repository, readHistory: () => prior, readReleases: async () => {
      requests++;
      return prior.flatMap(s => Object.values(s.entries).map(release));
    },
  });
  assert.equal(requests, 1);
  assert.deepEqual(state, before);
  assert.deepEqual(restored.entries, state.entries);
  const { manifest } = buildCatalogArtifacts({
    entries: Object.values(restored.entries), history: restored.history,
    githubRepo: repository, includeOfficialFallback: true,
  });
  for (const t of targets) {
    const rows = manifest.apps.filter(row => row.id === t.id);
    assert.deepEqual(rows.map(row => row.version), ["2.10", "2.9", "2.8", "2.7", "2.6"]);
    assert.ok(rows.slice(1).every(row => row.sources.every(s => s.kind === "mirror")));
  }
  assert.equal(await restoreDesktopHistory(restored, config, {
    repository, readReleases: unavailable, readHistory: unavailable,
  }), restored);
});

test("never manufacture slots from newer releases, incorrect metadata, duplicates or a different target", async () => {
  const target = targets[0], slot = key(target);
  const versions = ["3.1", "3.0-rc.1", "2.9", "2.8", "2.7", "2.6", "2.5", "2.4", "2.3", "2.2", "2.1", "2.0"];
  const history = versions.map(receipt);
  history[10].entries[slot].sha256 = history[11].entries[slot].sha256;
  const rows = history.map(s => release(s.entries[slot]));
  rows[2].draft = true;
  rows[3].prerelease = true;
  rows[4].assets[0].digest = "sha256:" + sha("different");
  rows[5].assets[0].state = "new";
  rows[6].assets[0].size = 5;
  rows[7].assets[0].browser_download_url = "https://example.org/file.exe";
  history[8].entries[slot].platform = "windows-arm64";
  history[9].entries[slot].installerKind = "portable-zip";
  const state = await restoreDesktopHistory(receipt("3.0"), config, {
    repository, filterId: target.id, readReleases: async () => rows, readHistory: () => history,
  });
  assert.deepEqual(Object.keys(state.history), [slot]);
  assert.deepEqual(state.history[slot].map(row => row.version), ["2.1"]);
  assert.equal(state.entries[slot].version, "3.0");
});
