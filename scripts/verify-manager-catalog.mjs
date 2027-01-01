// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyLock } from "./manager-rules.mjs";

const read = file => readFileSync(file, "utf8");
const desktop = catalog => catalog.apps.filter(item => item.kind === "desktop");

export function assertCatalog(raw, checksum, sums, expected) {
  const digest = createHash("sha256").update(raw).digest("hex");
  assert.equal(checksum.trim(), digest + "  catalog.json", "Catalog checksum mismatch");
  const actual = JSON.parse(raw);
  assert.equal(actual.schemaVersion, expected.manifest.schemaVersion);
  assert.deepEqual(actual.allowedRedirectHosts, expected.manifest.allowedRedirectHosts);
  assert.deepEqual(actual.desktopHistory, expected.manifest.desktopHistory);
  assert.deepEqual(desktop(actual), desktop(expected.manifest), "Desktop order, versions or metadata differ");
  assert.equal(sums, expected.sha256SumsText, "Artifact checksums differ");
  return { desktopEntries: desktop(actual).length, digest };
}

export async function verifyCatalog() {
  const lock = verifyLock();
  // This copy is reviewed with the pin. It does not include the mirror-specific
  // signed runtime policy. CLI records are verified separately by the mirror.
  const { buildCatalogArtifacts } = await import("./lib/manager-catalog.mjs");
  const state = JSON.parse(read("state/manifest-state.json"));
  const env = process.env;
  const expected = buildCatalogArtifacts({
    entries: Object.values(state.entries), history: state.history,
    githubRepo: env.MIRROR_GITHUB_REPO || "zanescope/cca-app-mirror",
    workerBaseUrl: env.MIRROR_WORKER_BASE_URL, gitcodeRepo: env.MIRROR_GITCODE_REPO,
    cnS3Endpoint: env.CN_S3_ENDPOINT, cnS3Bucket: env.CN_S3_BUCKET,
    cnS3AddressingStyle: env.CN_S3_ADDRESSING_STYLE,
  });
  const result = assertCatalog(read("catalog/catalog.json"), read("catalog/catalog.sha256"),
    read("catalog/SHA256SUMS.txt"), expected);
  console.log("Manager", lock.commit, "matches", result.desktopEntries, "desktop rows, catalog", result.digest);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await verifyCatalog();
}
