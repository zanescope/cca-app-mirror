"""Read just the two version identities. Never extract or execute the installer."""
import hashlib
import json
import re
import struct
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile


def member(archive, name, limit):
    matches = [entry for entry in archive.infolist()
               if entry.filename.replace("\\", "/").lower() == name.lower()]
    if len(matches) != 1 or matches[0].filename != name or not 0 < matches[0].file_size <= limit:
        raise ValueError("Missing, ambiguous or oversized " + name)
    return archive.read(matches[0])


def app_version(asar):
    marker, header, payload, length = struct.unpack_from("<IIII", asar)
    start = 8 + header
    if (marker != 4 or header != payload + 4 or not 0 < length <= 16 * 1024**2
            or not 16 + length <= start <= len(asar) or start - 16 - length > 3):
        raise ValueError("Invalid ASAR header")
    entry = json.loads(asar[16:16 + length])["files"]["package.json"]
    size = entry["size"]
    if ("link" in entry or entry.get("unpacked") or type(size) is not int
            or not 0 < size <= 1024**2 or not re.fullmatch(r"[0-9]{1,10}", entry["offset"])):
        raise ValueError("Invalid ASAR package.json entry")
    offset = start + int(entry["offset"])
    raw = asar[offset:offset + size]
    integrity = entry.get("integrity")
    if len(raw) != size or (integrity is not None and (
            integrity["algorithm"] != "SHA256" or integrity["hash"] != hashlib.sha256(raw).hexdigest())):
        raise ValueError("Invalid ASAR package.json contents")
    package = json.loads(raw)
    if (package["name"] != "openai-codex-electron" or package["productName"] != "Codex"
            or not re.fullmatch(r"[0-9]{1,10}(\.[0-9]{1,10}){2}", package["version"])):
        raise ValueError("Unexpected Codex application identity")
    return package["version"]


def inspect(path, arch):
    with ZipFile(path) as archive:
        xml = member(archive, "AppxManifest.xml", 1024**2).decode("utf-8-sig")
        if "<!DOCTYPE" in xml:
            raise ValueError("Unexpected manifest DTD")
        root = ET.fromstring(xml)
        ns = "{http://schemas.microsoft.com/appx/manifest/foundation/windows10}"
        identity, = root.findall(ns + "Identity")
        version = identity.attrib["Version"]
        if (root.tag != ns + "Package" or identity.get("Name") != "OpenAI.Codex"
                or identity.get("Publisher") != "CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B"
                or arch not in ("x64", "arm64") or identity.get("ProcessorArchitecture") != arch
                or not re.fullmatch(r"[0-9]{1,5}(\.[0-9]{1,5}){3}", version)
                or any(int(part) > 65535 for part in version.split("."))):
            raise ValueError("Unexpected Codex MSIX identity")
        app = app_version(member(archive, "app/resources/app.asar", 256 * 1024**2))
        return {"appVersion": app, "packageVersion": version, "packageFormat": "msix"}


if __name__ == "__main__":
    print(json.dumps(inspect(sys.argv[1], sys.argv[2])))
