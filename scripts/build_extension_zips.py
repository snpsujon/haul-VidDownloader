"""Build the store packages for the browser extension.

    python scripts/build_extension_zips.py

Writes extension/store/haul-<version>-chrome-web-store.zip and haul-<version>-firefox.zip,
with each manifest at the root of its zip.

The Chrome copy leaves out the manifest's "key" field. The key stays in extension/chrome so an
unpacked copy keeps the fixed ID the PC helper allows, but the Chrome Web Store rejects packages
that contain one ("key field is not allowed in manifest").
"""
import json
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXT = ROOT / "extension"
STORE = EXT / "store"


def build(folder: Path, out_name: str, drop_key: bool) -> Path:
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    if drop_key:
        manifest.pop("key", None)
    out = STORE / out_name.format(version=manifest["version"])
    STORE.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("manifest.json", json.dumps(manifest, indent=2, ensure_ascii=False) + "\n")
        for f in sorted(folder.rglob("*")):
            name = f.relative_to(folder).as_posix()
            if f.is_file() and name != "manifest.json":
                z.write(f, name)
    # Check the result the way the store would.
    with zipfile.ZipFile(out) as z:
        packed = json.loads(z.read("manifest.json"))
        if drop_key and "key" in packed:
            sys.exit(f"{out.name} still has a key field")
    return out


if __name__ == "__main__":
    print(build(EXT / "chrome", "haul-{version}-chrome-web-store.zip", drop_key=True))
    print(build(EXT / "firefox", "haul-{version}-firefox.zip", drop_key=False))
