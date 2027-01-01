import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { files, git, lockFile, verifyLock } from "../scripts/manager-rules.mjs";
import { assertCatalog } from "../scripts/verify-manager-catalog.mjs";
import { selectSource } from "../scripts/sync-manager-rules.mjs";
import { buildCatalogArtifacts } from "../scripts/lib/manager-catalog.mjs";

const read = name => fs.readFileSync(name, "utf8");
const checksum = raw => createHash("sha256").update(raw).digest("hex") + "  catalog.json\n";
function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cca-rule-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("only approved rule files can be written, and changing one invalidates the lock", t => {
  const dir = temp(t);
  for (const file of [lockFile, ...files.keys()]) {
    assert.match(file, /^(manager-rules\.lock\.json|scripts\/lib\/[a-z-]+\.mjs|tests\/client_versions\.json)$/);
    assert.notEqual(file, "scripts/lib/catalog.mjs");
    const copy = path.join(dir, file);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(file, copy);
  }
  verifyLock(dir);
  fs.appendFileSync(path.join(dir, "scripts/lib/client-version.mjs"), "\n// drift\n");
  assert.throws(() => verifyLock(dir), /Rule changed/);
});

test("the manager rebuild rejects a changed digest and a rehashed wrong MSIX version", () => {
  const state = JSON.parse(read("state/manifest-state.json"));
  const expected = buildCatalogArtifacts({
    entries: Object.values(state.entries), history: state.history, githubRepo: "zanescope/cca-app-mirror",
  });
  const raw = read("catalog/catalog.json");
  const sums = read("catalog/SHA256SUMS.txt");
  const digest = read("catalog/catalog.sha256");
  assertCatalog(raw, digest, sums, expected);
  const bad = JSON.parse(raw);
  const codex = bad.apps.find(row => row.id === "codex-desktop" && row.platform === "windows-x64");
  codex.packageVersion = "0.0.0.0";
  const changed = JSON.stringify(bad);
  assert.throws(() => assertCatalog(changed, digest, sums, expected), /checksum mismatch/);
  assert.throws(() => assertCatalog(changed, checksum(changed), sums, expected), /Desktop order/);
});

test("tracking waits for main to include the pin and refuses divergent source history", t => {
  const dir = temp(t);
  const run = (...args) => git(dir, ...args).trim();
  const commit = message => {
    run("-c", "user.name=Tests", "-c", "user.email=tests@example.invalid", "commit", "--allow-empty", "-m", message);
    return run("rev-parse", "HEAD");
  };
  run("init", "-q");
  const base = commit("base");
  const pin = commit("pin");
  const head = commit("next change");
  const set = (branch, sha) => run("update-ref", "refs/remotes/origin/" + branch, sha);
  set("main", base);
  assert.throws(() => selectSource(dir, pin), /Neither approved/);
  set("codex/review-0.1.0-7139", head);
  assert.equal(selectSource(dir, pin).head, head);
  set("main", pin);
  assert.deepEqual(selectSource(dir, pin), { name: "main", head: pin });
});
