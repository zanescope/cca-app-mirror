import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { discoverTargets } from "./claude-release.mjs";

export function inspectCodexMsix(file, platform) {
  const reader = fileURLToPath(new URL("inspect-codex-msix.py", import.meta.url));
  const python = process.platform === "win32" ? "python" : "python3";
  return JSON.parse(execFileSync(python, ["-I", reader, file, platform.slice("windows-".length)], {
    encoding: "utf8", timeout: 90000, maxBuffer: 65536, windowsHide: true, stdio: "pipe",
  }));
}

// Keep the receipt in mirror state only. The catalog contains the measured pair.
export function checkInspection(row) {
  if (row.id !== "codex-desktop" || !row.platform.startsWith("windows-")) return;
  if (row.kind !== "desktop" || row.installerKind !== "native-installer" ||
      row.inspectedSha256 !== row.sha256 || !/^[a-f0-9]{64}$/.test(row.sha256) ||
      !/^\d{1,10}(\.\d{1,10}){2}$/.test(row.appVersion) ||
      !row.packageVersion || row.packageFormat !== "msix" || !row.fileName.endsWith(".msix")) {
    throw new Error("Missing or inconsistent Codex MSIX inspection");
  }
}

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
