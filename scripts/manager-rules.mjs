// SPDX-License-Identifier: AGPL-3.0-only
// Read the upstream checkout as Git blobs. Never execute incoming PR code in the writer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const lockFile = "manager-rules.lock.json";
export const manager = "zanescope/CCA-App-Manager";
export const modules = ["client-version", "desktop-history", "catalog-entry", "codex-msix",
  "sparkle", "artifact", "upstream-http"];
export const files = new Map(modules.map(name => [
  "scripts/lib/" + name + ".mjs", "mirror-kit/scripts/lib/" + name + ".mjs",
]));
// catalog.mjs in the mirror additionally verifies the signed Claude runtime.
// Keep the upstream builder separate as a reference for the desktop projection.
files.set("scripts/lib/manager-catalog.mjs", "mirror-kit/scripts/lib/catalog.mjs");
files.set("tests/client_versions.json", "tests/fixtures/client_versions.json");
const watched = [...files.values(), "tests/fixtures/client_version_governance.json",
  "src/features/lifecycle/clientUpdates.ts", "src/features/lifecycle/versionDecision.ts",
  "src/features/lifecycle/activeInstallation.ts", "crates/engines/installer/src/manifest.rs",
  "crates/workbench/src/download/release_history.rs", "crates/workbench/src/scan/versions.rs",
  "tests/frontend/client-version-governance.test.ts", "tests/frontend/catalog-version-order.test.ts",
  "tests/frontend/catalog-versions.test.jsx", "tests/frontend/catalog-download.test.jsx",
  "scripts/test-mirror-kit.mjs", "scripts/test-mirror-kit-phase2.mjs"];
const hash = text => createHash("sha256").update(text).digest("hex");
const lf = text => text.replaceAll("\r\n", "\n");
const read = name => fs.readFileSync(name, "utf8");
export const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], {
  encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
});
function revision(value) {
  assert.match(value, /^[a-f0-9]{40}$/, "Expected a full manager commit SHA");
  return value;
}

export function readLock(root = ".") {
  const lock = JSON.parse(read(path.join(root, lockFile)));
  assert.equal(lock.repository, manager);
  revision(lock.commit);
  return lock;
}

export function snapshot(repo, sha) {
  revision(sha);
  const contents = new Map();
  const checksums = {};
  for (const [dest, src] of files) {
    const data = lf(git(repo, "show", sha + ":" + src));
    assert.ok(data.length > 0 && !data.includes("\0"), "Invalid source: " + src);
    contents.set(dest, data);
    checksums[dest] = hash(data);
  }
  // Use Git tree IDs for decision and test code that is exercised only in the manager.
  const tree = git(repo, "ls-tree", "-r", sha, "--", ...watched);
  const lock = { repository: manager, commit: sha, rules: hash(lf(tree)), checksums };
  return { lock, contents };
}

export function verifyLock(root = ".", upstream) {
  const lock = readLock(root);
  assert.deepEqual(Object.keys(lock.checksums).sort(), [...files.keys()].sort());
  for (const name of files.keys()) {
    assert.equal(hash(lf(read(path.join(root, name)))), lock.checksums[name], "Rule changed: " + name);
  }
  if (upstream) {
    assert.equal(git(upstream, "rev-parse", "HEAD").trim(), lock.commit, "Wrong manager checkout");
    assert.deepEqual(lock, snapshot(upstream, lock.commit).lock, "Lock differs from the pinned manager");
  }
  return lock;
}

export function stage(repo, sha, root = ".") {
  const { contents, lock } = snapshot(repo, sha);
  for (const [dest, body] of contents) {
    const target = path.resolve(root, dest);
    if (fs.existsSync(target) && lf(read(target)) === body) continue;
    fs.writeFileSync(target, body);
  }
  fs.writeFileSync(path.resolve(root, lockFile), JSON.stringify(lock, null, 2) + "\n");
  return lock;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [, , cmd, repo, sha] = process.argv;
  if (cmd === "revision") console.log(readLock().commit);
  else if (cmd === "check") console.log("Verified manager revision", verifyLock(".", repo).commit);
  else if (cmd === "stage" && repo && sha) stage(repo, sha);
  else throw new Error("Expected revision, check [manager checkout], or stage <repo> <SHA>");
}
