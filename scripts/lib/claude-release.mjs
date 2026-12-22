// Data only. Never import, evaluate or launch files from an installer.
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

export const RUNTIME = "claude-code-runtime";
export const BASE = "https://downloads.claude.ai/claude-code-releases";
export const platforms = ["windows-x64", "windows-arm64", "macos-x64", "macos-arm64", "linux-x64", "linux-arm64"];
const limit = 128 * 1024;
const key = createPublicKey({
  key: Buffer.from(readFileSync(new URL("claude-release-key.b64", import.meta.url), "utf8"), "base64"),
  format: "der", type: "pkcs1",
});
const fingerprint = createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");

function targetsFor({ version, platforms: files }) {
  if (typeof version !== "string" || version.length > 48 || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("Invalid Claude runtime version");
  }
  return platforms.map(platform => {
    const host = platform.replace(/^windows-/, "win32-").replace(/^macos-/, "darwin-");
    const data = files?.[host];
    const bundle = host.startsWith("darwin-") && data?.bundle;
    const name = bundle ? "claude.app.tar.zst" : host.startsWith("win32-") ? "claude.exe.zst" : "claude.zst";
    const { checksum, size } = bundle || data || {};
    if ((!bundle && data?.binary !== name) || !/^[0-9a-f]{64}$/.test(checksum)
        || !Number.isSafeInteger(size) || size <= 0 || size > 512 * 1024 * 1024) {
      throw new Error("Invalid or missing payload for " + platform);
    }
    return {
      id: RUNTIME, kind: "cli", platform, installerKind: "cli-binary",
      strategy: "direct-url", version, sizeBytes: size, sha256: checksum,
      url: [BASE, version, host, name].join("/"),
      fileNameTemplate: "Claude-Code-{version}-{platform}.zst",
    };
  });
}

export function verifyRelease({ manifest, signature }, embedded) {
  if ([manifest, signature].some(s => typeof s !== "string" || Buffer.byteLength(s) > limit)) {
    throw new Error("Invalid release metadata");
  }
  const sig = JSON.parse(signature);
  if (sig.schema !== 1 || sig.algorithm !== "RSASSA-PKCS1-v1_5-SHA512" ||
      sig.publicKeySha256 !== fingerprint || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig.signature) ||
      !verify("sha512", Buffer.from("claude-code-manifest-v1\0" + manifest), key, Buffer.from(sig.signature, "base64"))) {
    throw new Error("Invalid Anthropic release signature");
  }
  const targets = targetsFor(JSON.parse(manifest));
  if (embedded && !isDeepStrictEqual(embedded, targets)) throw new Error("Desktop and signed release disagree");
  return targets;
}

export async function fetchRelease(embedded, fetchImpl = fetch) {
  async function read(name) {
    const url = [BASE, embedded[0].version, name].join("/");
    const response = await fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(30000) });
    if (!response.ok || !response.body) throw new Error(name + " HTTP " + response.status);
    const buffers = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw new Error("Oversized " + name);
      buffers.push(chunk);
    }
    return Buffer.concat(buffers).toString("utf8");
  }
  const manifest = await read("manifest.zst.json");
  const signature = await read("manifest.zst.json.raw-sig.json");
  verifyRelease({ manifest, signature }, embedded);
  return { manifest, signature };
}

// Locate bounded JSON objects around the release origin without relying on chunk names,
// JS variable names, field order or a fixed Desktop -> Code version table.
export function discoverTargets(asar) {
  let targets;
  const headerEnd = 8 + asar.readUInt32LE(4);
  const jsonSize = asar.readUInt32LE(12);
  if (asar.readUInt32LE(0) !== 4 || jsonSize > 32 * 1024 * 1024 || 16 + jsonSize > headerEnd) {
    throw new Error("Bad ASAR header");
  }
  let end = headerEnd;
  let budget = 160 * 1024 * 1024;
  function walk(entries, dir = "") {
    for (const [name, entry] of Object.entries(entries)) {
      const file = dir + name;
      if (entry.files) {
        walk(entry.files, file + "/");
        continue;
      }
      if (entry.unpacked || entry.link || !entry.size) continue;
      const start = headerEnd + Number(entry.offset);
      const stop = start + entry.size;
      if (!Number.isSafeInteger(stop) || start < headerEnd || stop > asar.length) throw new Error("Invalid ASAR extent");
      end = Math.max(end, stop);
      if (file.startsWith("node_modules/") || !/\.(?:c?js|json)$/.test(file) || entry.size > 32 * 1024 * 1024) continue;
      if ((budget -= entry.size) < 0) throw new Error("ASAR scan limit exceeded");
      const buf = asar.subarray(start, stop);
      let hits = 0;
      for (let p = buf.indexOf(BASE); p !== -1; p = buf.indexOf(BASE, p + BASE.length)) {
        if (++hits > 64) throw new Error("Too many release references");
        const item = enclosingPin(buf, p);
        if (!item) continue;
        const { manifest, version, baseUrl } = item;
        const rc = /^[a-f0-9]{40}$/.test(manifest.commit) && baseUrl === BASE + "/rc/" + manifest.commit;
        if ((baseUrl !== BASE && !rc) || version !== manifest.version) throw new Error("Unknown Desktop release origin or version");
        const found = targetsFor(manifest);
        if (targets && !isDeepStrictEqual(found, targets)) throw new Error("Ambiguous Desktop release");
        targets = found;
      }
    }
  }
  walk(JSON.parse(asar.subarray(16, 16 + jsonSize)).files);
  if (end !== asar.length || !targets) throw new Error("Incomplete ASAR or missing Desktop release");
  return targets;
}

function enclosingPin(buf, pos) {
  const region = buf.subarray(Math.max(0, pos - limit), pos + limit);
  const offset = Math.min(pos, limit);
  let start = offset;
  for (let i = 0; i < 64 && start > 0; i++) {
    start = region.lastIndexOf("{", start - 1);
    if (start < 0) break;
    // Match a JSON object, respecting quoted braces and escapes.
    let quoted = false, depth = 0;
    for (let j = start; j < Math.min(region.length, start + limit); j++) {
      const c = region[j];
      if (quoted && c === 92) j++;
      else if (c === 34) quoted = !quoted;
      else if (!quoted && c === 123) depth++;
      else if (!quoted && c === 125 && --depth === 0) {
        if (j > offset) {
          let item;
          try { item = JSON.parse(region.subarray(start, j + 1)); } catch { break; }
          if (item?.manifest && item.baseUrl && item.version) return item;
        }
        break;
      }
    }
  }
}
