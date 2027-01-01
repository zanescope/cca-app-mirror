import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { runProbeCycle } from "../scripts/probe-upstream.mjs";
import { buildCatalogArtifacts } from "../scripts/lib/catalog.mjs";
import { stableHistory } from "../scripts/lib/desktop-history.mjs";
import { compareVersions } from "../scripts/lib/client-version.mjs";
import { pendingReleaseFiles } from "../scripts/lib/artifact.mjs";

const read = file => JSON.parse(fs.readFileSync(new URL(file, import.meta.url)));
const target = read("../upstream-sources.json").targets.find(t => t.strategy === "codex-msix");
const slot = target.id + ":" + target.platform;
const app = "26.1218.102019";
const pkg = "26.1218.14179.0";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const catalog = state => buildCatalogArtifacts({
  entries: Object.values(state.entries), history: state.history, githubRepo: "owner/mirror",
});

// Real ZIP, XML and ASAR framing. No installer needs to run in CI.
function fixture(version = app, build = pkg, arch = "x64", identity = "OpenAI.Codex") {
  return execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-c", String.raw`
import io,json,struct,sys,zipfile
version,build,arch,identity=sys.argv[1:]
data=json.dumps(dict(name="openai-codex-electron",productName="Codex",version=version)).encode()
header=json.dumps({"files":{"package.json":{"size":len(data),"offset":"3"}}}).encode()
padded=header+b"\0"*(-len(header)%4)
asar=struct.pack("<IIII",4,len(padded)+8,len(padded)+4,len(header))+padded+b"abc"+data
out=io.BytesIO()
with zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("AppxManifest.xml",f'<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="{identity}" Publisher="CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B" ProcessorArchitecture="{arch}" Version="{build}"/></Package>')
    archive.writestr("app/resources/app.asar",asar)
sys.stdout.buffer.write(out.getvalue())
`, version, build, arch, identity]);
}

function runner(t) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "mirror-codex-"));
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));
  return (bytes, previousState, options = {}) => runProbeCycle({
    outDir, config: { targets: [target] }, previousState,
    async fetchImpl(url, { method, headers, redirect }) {
      assert.equal(url, target.url);
      assert.equal(redirect, "error");
      const head = method === "HEAD";
      if (!head) {
        assert.ok(!options.headOnly, "unexpected installer download");
        assert.equal(headers["If-Match"], '"published"');
      }
      return new Response(head ? null : bytes, { headers: {
        "x-ms-meta-package_identity": "OpenAI.Codex", "x-ms-meta-architecture": "x64",
        "x-ms-meta-package_version": options.build ?? pkg, "content-length": String(bytes.length),
        etag: !head && options.rollover ? '"next"' : '"published"',
      } });
    },
  });
}

test("publish both measured versions, bind to exact bytes, and reuse an unchanged package", async t => {
  const probe = runner(t);
  const bytes = fixture();
  const { state, changed } = await probe(bytes);
  const row = state.entries[slot];
  assert.equal(row.inspectedSha256, sha(bytes));
  assert.equal(row.fileName, "Codex-" + app + "-windows-x64-pkg-" + pkg + ".msix");
  assert.deepEqual(fs.readFileSync(changed[0].localPath), bytes);
  const { manifest, catalogJson, catalogSha256 } = catalog(state);
  assert.equal(catalogSha256, sha(catalogJson));
  const [entry] = manifest.apps;
  assert.deepEqual([entry.version, entry.appVersion, entry.packageVersion, entry.packageFormat],
    [app, app, pkg, "msix"]);
  assert.equal(entry.inspectedSha256, undefined);
  assert.equal((await probe(bytes, state, { headOnly: true })).changed.length, 0);
  assert.equal((await probe(bytes, state, { build: "26.1218.6710.0", headOnly: true })).changed.length, 0);
  for (const patch of [{ sha256: "a".repeat(64) }, { version: "26.1218.51550" },
    { packageVersion: "26.1218.102019.0" }, { packageFormat: "exe" }, { appVersion: undefined }]) {
    assert.throws(() => catalog({ entries: { [slot]: { ...row, ...patch } } }));
  }
});

test("a newer revision keeps one application slot and an immutable asset name", async t => {
  const probe = runner(t);
  const older = "26.1218.6710.0";
  const first = await probe(fixture("26.1218.51550", older), undefined, { build: older });
  const next = await probe(fixture(), first.state);
  const build = "26.1218.14180.0";
  const last = await probe(fixture(app, build), next.state, { build });
  assert.notEqual(last.changed[0].fileName, next.changed[0].fileName);
  assert.deepEqual(catalog(last.state).manifest.apps.map(a => a.packageVersion), [build, older]);
  assert.equal(last.state.history[slot][0].upstreamUrl, undefined);
  const collision = { name: last.changed[0].fileName, digest: "sha256:" + sha("other") };
  assert.throws(() => pendingReleaseFiles(last.changed, [collision]), /overwrite/);
});

test("bad architecture, identity, ASAR, feed rollover and mislabeled packages cannot change state", async t => {
  const probe = runner(t);
  const bytes = fixture();
  await assert.rejects(probe(bytes, undefined, { rollover: true }), /changed during download/);
  await assert.rejects(probe(bytes, undefined, { build: "26.1218.6710.0" }), /disagree/);
  for (const invalid of [fixture(app, pkg, "arm64"), fixture(app, pkg, "x64", "Other"),
    fixture("26.1218.102019.0"), Buffer.from("not an MSIX")]) {
    await assert.rejects(probe(invalid));
  }
  const { state } = await probe(bytes);
  const conflict = structuredClone(state);
  conflict.entries[slot].etag = '"old"';
  await assert.rejects(probe(fixture("26.1218.102020"), conflict), /published package identity/);
  assert.equal(conflict.entries[slot].sha256, sha(bytes));
});

test("manager comparison vectors, digest deduplication and five stable releases", () => {
  for (const [a, b, expected] of read("client_versions.json")) {
    assert.equal(compareVersions(a, b), expected);
  }
  const rows = ["1", "2", "10", "3", "4", "6", "9-rc.1"].map(n => ({
    version: "1.2." + n, appVersion: "1.2." + n, sha256: sha(n),
  }));
  assert.deepEqual(stableHistory([...rows, rows[2]]).map(row => row.version),
    ["1.2.10", "1.2.6", "1.2.4", "1.2.3", "1.2.2"]);
});

test("the website installer never acquires a Store package version or product ID", () => {
  const entry = { id: "claude-desktop", kind: "desktop", platform: "windows-x64", version: "20.12914.0",
    fileName: "Claude-20.12914.0.exe", installerKind: "native-installer", sha256: sha("exe"), sizeBytes: 3 };
  const [app] = catalog({ entries: { website: entry } }).manifest.apps;
  assert.equal(app.packageFormat, "exe");
  assert.equal(app.packageVersion, undefined);
  assert.equal(app.systemProductId, undefined);
});

test("checked-in Codex records reproduce the published version pairs in manager order", () => {
  const state = read("../state/manifest-state.json");
  const manifest = read("../catalog/catalog.json");
  const rows = input => input.apps.filter(row => row.id === target.id && row.platform === target.platform)
    .map(({ version, appVersion, packageVersion, packageFormat, sha256, sizeBytes }) =>
      ({ version, appVersion, packageVersion, packageFormat, sha256, sizeBytes }));
  const actual = rows(manifest);
  assert.ok(actual.length > 0 && actual.length <= 5);
  assert.deepEqual(actual, rows(catalog(state).manifest));
  for (const row of actual) {
    assert.equal(row.version, row.appVersion);
    assert.equal(row.packageFormat, "msix");
    assert.ok(row.packageVersion);
  }
  const file = new URL("../catalog/catalog.json", import.meta.url);
  const digest = fs.readFileSync(new URL("catalog.sha256", file), "utf8").split(/\s+/)[0];
  assert.equal(sha(fs.readFileSync(file)), digest);
});
