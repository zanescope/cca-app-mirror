import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { discoverTargets } from "./claude-release.mjs";

// Extract only selected streams. Never unpack untrusted paths into the checkout.
function extract(cmd, args, dmg = false) {
  const result = spawnSync(cmd, args, { timeout: 180000, maxBuffer: 512 * 1024 * 1024 });
  if (result.error) throw result.error;
  const error = result.stderr.toString().trim();
  // Some 7-Zip versions report an HFS header warning even for intact read-only DMGs.
  // Still require a complete ASAR with valid extents and independently signed payloads.
  const hfsWarning = dmg && result.status === 2 && /^(?:\d+\.hfs\s+)?ERRORS:\s+Headers Error$/.test(error);
  if ((result.status !== 0 && !hfsWarning) || !result.stdout.length) {
    throw new Error("Cannot read Desktop archive with " + cmd + ": " + error.slice(0, 250));
  }
  return result.stdout;
}

export function inspectDesktop(file) {
  const seven = (archive, name) => extract("7z", ["x", "-so", "-r", archive, name], archive.endsWith(".dmg"));
  switch (path.extname(file)) {
    case ".deb":
      return discoverTargets(extract("bash", [
        "-o", "pipefail", "-c",
        'dpkg-deb --fsys-tarfile "$1" | tar -xOf - --wildcards "*/resources/app.asar"', "extract", file,
      ]));
    case ".dmg":
      return discoverTargets(seven(file, "app.asar"));
    case ".exe": {
      const pkg = file + ".nupkg";
      fs.writeFileSync(pkg, seven(file, "*-full.nupkg"));
      return discoverTargets(seven(pkg, "app.asar"));
    }
    default:
      throw new Error("Unsupported Claude Desktop package");
  }
}
