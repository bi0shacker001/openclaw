"""Install the latest successful fork build using the native user launcher."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from urllib.request import urlopen

REPO = "bi0shacker001/openclaw"
ROOT = Path.home() / ".openclaw/git-install"


def update(root, release, check):
    sha = release["target_commitish"]
    if not re.fullmatch("[0-9a-f]{40}", sha) or release["tag_name"] != "build-" + sha:
        print("No automated build selected")
        return
    info = root / "openclaw/dist/build-info.json"
    if json.loads(info.read_text())["commit"] == sha:
        print("Already running", sha)
        return
    asset, = [a for a in release["assets"] if a["name"] == "openclaw.tgz"]
    url = f"https://github.com/{REPO}/releases/download/build-{sha}/openclaw.tgz"
    if asset["browser_download_url"] != url:
        raise ValueError("Unexpected asset URL")
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp) / "openclaw.tgz"
        with urlopen(url, timeout=90) as source, archive.open("wb") as output:
            shutil.copyfileobj(source, output)
        with archive.open("rb") as data:
            digest = hashlib.sha256()
            for chunk in iter(lambda: data.read(1024 * 1024), b""):
                digest.update(chunk)
            if "sha256:" + digest.hexdigest() != asset["digest"]:
                raise ValueError("Release digest mismatch")
        with tarfile.open(archive) as package:
            if json.load(package.extractfile("package/dist/build-info.json"))["commit"] != sha:
                raise ValueError("Package commit mismatch")
        print("Verified", sha, flush=True)
        if check:
            return
        subprocess.run(["node", root / "openclaw-launcher.mjs", "update", "--yes"],
                       env=dict(os.environ, OPENCLAW_UPDATE_PACKAGE_SPEC=archive.as_uri()), check=True)
        if json.loads(info.read_text())["commit"] != sha:
            raise RuntimeError("Native updater did not activate the requested commit")


if __name__ == "__main__":
    if os.getuid() == 0 or sys.argv[1:] not in ([], ["--check"]):
        raise SystemExit("Run as the gateway user with optional --check")
    with urlopen(f"https://api.github.com/repos/{REPO}/releases/latest", timeout=30) as response:
        latest = json.load(response)
    update(ROOT, latest, "--check" in sys.argv)
