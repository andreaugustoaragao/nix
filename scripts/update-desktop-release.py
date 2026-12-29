#!/usr/bin/env python3
"""Pin one or both published native architectures after verifying their archives."""

import argparse
import base64
import hashlib
import json
from pathlib import Path
import tempfile
from urllib.request import Request, urlopen


SYSTEMS = ("aarch64-linux", "x86_64-linux")


def download(url):
    return urlopen(Request(url, headers={"User-Agent": "nix-desktop-release-update"}), timeout=120)


def existing_systems(entry):
    if "systems" in entry:
        return dict(entry["systems"])
    if "hashes" in entry:
        return {
            system: {
                "version": entry["version"],
                "sourceRevision": entry["sourceRevision"],
                "hash": digest,
            }
            for system, digest in entry["hashes"].items()
        }
    return {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("application", choices=("folio", "vereda", "vitals"))
    parser.add_argument("version")
    parser.add_argument("--system", choices=SYSTEMS, help="pin only this architecture")
    args = parser.parse_args()
    base = f"https://github.com/andrearagao/desktop-releases/releases/download/{args.application}-v{args.version}"
    with download(base + "/release.json") as response:
        manifests = json.load(response)
    with download(base + "/SHA256SUMS") as response:
        sums = dict(reversed(line.split()) for line in response.read().decode().splitlines() if line.strip())
    if args.system:
        target_systems = [args.system]
    else:
        target_systems = [
            system
            for system in SYSTEMS
            if any(item["system"] == system for item in manifests)
        ]
        if not target_systems:
            raise ValueError(f"no supported architectures found in {args.application} {args.version} release.json")
    path = Path(__file__).resolve().parents[1] / "pkgs/desktop-releases.json"
    pins = json.loads(path.read_text())
    systems = existing_systems(pins.get(args.application, {}))
    updated = []
    for system in target_systems:
        manifest, = [item for item in manifests if item["system"] == system]
        if manifest["application"] != args.application or manifest["version"] != args.version:
            raise ValueError(f"release manifest does not match {args.application} {args.version}")
        revision = manifest["sourceRevision"]
        filename = f"{args.application}-{args.version}-{system}.tar.gz"
        digest = hashlib.sha256()
        with download(base + "/" + filename) as response:
            while chunk := response.read(1024 * 1024):
                digest.update(chunk)
        if digest.hexdigest() != sums[filename]:
            raise ValueError(f"checksum mismatch for {filename}")
        sri_hash = "sha256-" + base64.b64encode(digest.digest()).decode()
        systems[system] = {
            "version": args.version,
            "sourceRevision": revision,
            "hash": sri_hash,
        }
        updated.append(f"{system}@{revision}")
    pins[args.application] = {"systems": dict(sorted(systems.items()))}
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as output:
        json.dump(pins, output, indent=2)
        output.write("\n")
        temporary = Path(output.name)
    temporary.chmod(0o644)
    temporary.replace(path)
    print(f"Pinned {args.application} {args.version} for {', '.join(updated)}")


if __name__ == "__main__":
    main()
