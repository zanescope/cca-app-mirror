import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE, RUNTIME, discoverTargets, verifyRelease, fetchRelease } from "../scripts/lib/claude-release.mjs";
import { sync } from "../scripts/sync-catalog.mjs";
import { githubOnly } from "../scripts/verify-runtime.mjs";
import { buildCatalogArtifacts } from "../scripts/lib/catalog.mjs";
import { runProbeCycle } from "../scripts/probe-upstream.mjs";
const release = JSON.parse(fs.readFileSync(new URL("claude-code-release.json", import.meta.url)));
const manifest = JSON.parse(release.manifest);
const targets = verifyRelease(release);
const { version } = manifest;
const pin = { version, manifest, baseUrl: BASE };
function asar(...pins) {
  const bytes = Buffer.from(pins.map(p => "const x=JSON.parse('" + JSON.stringify(p) + "')").join("\n"));
  const json = Buffer.from(JSON.stringify({files:{"renamed.cjs":{offset:"0", size:bytes.length}}}));
  const header = Buffer.alloc(16);
  header.writeUInt32LE(4);
  header.writeUInt32LE(json.length + 8, 4);
  header.writeUInt32LE(json.length, 12);
  return Buffer.concat([header, json, bytes]);
}
test("renamed chunks, reordered fields, different wrappers and promoted builds", () => {
  assert.equal(targets.length, 6);
  assert.deepEqual(discoverTargets(asar(pin, { baseUrl: BASE + "/rc/" + manifest.commit, manifest, version })), targets);
  assert.equal(targets.filter(t => t.url.endsWith("claude.app.tar.zst")).length, 2);
  assert.ok(targets.every(t => t.url.startsWith(BASE + "/" + version + "/")));
  assert.throws(() => discoverTargets(asar({ ...pin, baseUrl: BASE + "/rc/" + "0".repeat(40) })));
  assert.throws(() => discoverTargets(asar({ ...pin, version: "../i" })));
  assert.throws(() => discoverTargets(asar(pin, { ...pin, version:"1.2.3", manifest:{ ...manifest, version:"1.2.3" } })));
  assert.throws(() => discoverTargets(asar(pin).subarray(0,-1)));
});
test("reject bad signatures, tampering, new keys, unexpected platforms and conflicting pins", async () => {
  assert.throws(() => verifyRelease({ ...release, manifest: release.manifest + " " }));
  for (const patch of [{ signature: "AAAA" }, { publicKeySha256: "00".repeat(32) }, { algorithm:"new" }]) {
    assert.throws(() => verifyRelease({ ...release, signature: JSON.stringify({ ...JSON.parse(release.signature), ...patch }) }));
  }
  assert.throws(() => verifyRelease(release, targets.slice(1)));
  await assert.rejects(fetchRelease(targets, async () => new Response("x".repeat(131073))), /Oversized/);
  const record = await fetchRelease(targets, async url => {
    assert.ok(url.startsWith(BASE + "/" + version + "/manifest.zst.json"));
    return new Response(url.endsWith("raw-sig.json") ? release.signature : release.manifest);
  });
  assert.deepEqual(record, release);
});
const rows = targets.map(t => ({
  ...t, claudeCodeRelease:release, releaseTag:RUNTIME + "-" + version, fileName:t.platform + ".zst",
  objectKey:"cdn/" + t.platform, syncedAt:"2026-01-01",
}));
test("catalog carries exact signed bytes, only GitHub and all architectures", () => {
  const options = { githubRepo:"owner/mirror", workerBaseUrl:"https://other.example", gitcodeRepo:"owner/mirror", includeOfficialFallback:true };
  const result = buildCatalogArtifacts({entries:rows,...options});
  assert.equal(result.manifest.apps.length, 6);
  for (const app of result.manifest.apps) {
    assert.deepEqual(app.claudeCodeRelease, release);
    assert.equal(app.sources.length, 1);
    assert.ok(app.sources[0].url.startsWith("https://github.com/owner/mirror/releases/download/"));
  }
  assert.throws(() => buildCatalogArtifacts({entries:[{...rows[0], sizeBytes:9}],...options}));
});
test("block official host, impostor hosts and redirect to official even after GitHub", async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), "readback-"));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const fetchImpl = githubOnly(() => Response.redirect(BASE, 302));
  for (const host of [BASE, "https://github.com.invalid", "https://github.com:8443/"]) assert.throws(() => fetchImpl(host));
  await assert.rejects(runProbeCycle({
    config:{targets:[{...targets[0], url:"https://github.com/owner/mirror"}]}, outDir:dir, fetchImpl,
  }), /blocked/);
  await assert.rejects(runProbeCycle({config:{targets:[targets[0]]},outDir:dir,fetchImpl:async () => new Response("broken")}), /Size mismatch/);
});
test("no network for a bound desktop, a missing platform triggers repair", async () => {
  const desktop = { id:"claude-desktop", sha256:"aa".repeat(32), runtimeForSha256:"aa".repeat(32), runtimeVersion:version, platform:"windows-x64" };
  const entries = { desktop };
  for (const row of rows) entries[[RUNTIME,version,row.platform].join(":")] = row;
  const options = {outDir:"staging",previousState:{entries}, config:{targets:[]}, fetchImpl:() => assert.fail("unexpected download")};
  const warm = await sync({...options, filterId:RUNTIME});
  assert.deepEqual(warm.changed, []);
  delete entries[[RUNTIME,version,"macos-x64"].join(":")];
  await assert.rejects(sync({...options, filterId:RUNTIME}), /unexpected download/);
  assert.deepEqual(Object.keys(entries).length, 6);
});
test("a failing unrelated app never blocks a valid desktop group or overwrites its previous records", async () => {
  const entries = { "other:linux-x64": { version:"1" } };
  const target = { id:"other",platform:"linux-x64",strategy:"unsupported" };
  const desktop = { id:"claude-desktop",platform:"windows-x64",strategy:"direct-url",
    version:"22.1.0", url:"https://downloads.claude.ai/example.exe", extension:".exe" };
  const dir = fs.mkdtempSync(join(tmpdir(), "paired-"));
  try {
    for (const row of rows) entries[[RUNTIME,version,row.platform].join(":")] = row;
    const result = await sync({config:{targets:[target,desktop]}, previousState:{entries}, outDir:dir,
      fetchImpl:async () => new Response("installer fixture"), inspect:() => targets });
    assert.deepEqual(result.failures,["other"]);
    assert.equal(result.changed.length,1);
    assert.equal(result.state.entries["claude-desktop:windows-x64"].runtimeVersion,version);
    assert.deepEqual(result.state.entries["other:linux-x64"],{version:"1"});
    assert.equal(entries["claude-desktop:windows-x64"],undefined);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});
test("keep last deb when only AppImage remains", async () => {
  const target = JSON.parse(fs.readFileSync("upstream-sources.json")).targets.find(t => t.keepIfFormatMissing);
  const entries = { [target.id + ":" + target.platform]: { version:"1" } };
  const result = await runProbeCycle({config:{targets:[target]},previousState:{entries},
    fetchImpl: async () => new Response("version: 9\nfiles:\n  - url: https://example.com/a.AppImage\n") });
  assert.equal(result.skipped.length,1);
  assert.deepEqual(result.state.entries, entries);
});
