"""Install the latest successful fork build using the native user launcher."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen

REPO = "bi0shacker001/openclaw"
ROOT = Path.home() / ".openclaw/git-install"


def update(root, release, check):
    sha = release["target_commitish"]
    tag = release["tag_name"]
    if not re.fullmatch("[0-9a-f]{40}", sha) or not re.fullmatch(r"v[0-9]+[.][0-9]+[.][0-9]+-omw[.][0-9]+", tag):
        print("No automated build selected")
        return
    info = root / "openclaw/dist/build-info.json"
    def installed():
        current = json.loads(info.read_text())
        return current.get("commit") == sha and current["version"] == tag[1:]

    if installed():
        print("Already running", sha)
        return
    asset, = [a for a in release["assets"] if a["name"] == "openclaw.tgz"]
    url = f"https://github.com/{REPO}/releases/download/{tag}/openclaw.tgz"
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
            build = json.load(package.extractfile("package/dist/build-info.json"))
            if build["commit"] != sha or build["version"] != tag[1:]:
                raise ValueError("Package commit mismatch")
        print("Verified", sha, flush=True)
        if check:
            return
        subprocess.run(["node", root / "openclaw-launcher.mjs", "update", "--yes"],
                       env=dict(os.environ, OPENCLAW_UPDATE_PACKAGE_SPEC=archive.as_uri()), check=True)
        if not installed():
            raise RuntimeError("Native updater did not activate the requested commit")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", choices=["fork", "upstream"])
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if os.getuid() == 0:
        raise SystemExit("Run as the gateway user")
    lock = (ROOT.parent / "update-source.lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX)
    selector = ROOT.parent / "update-source"
    source = args.source or (selector.read_text().strip() if selector.exists() else "fork")
    if args.source and not args.check:
        tmp = selector.with_suffix(".tmp")
        tmp.write_text(source + "\n")
        tmp.replace(selector)
    if source == "upstream":
        env = os.environ.copy()
        env.pop("OPENCLAW_UPDATE_PACKAGE_SPEC", None)
        subprocess.run(["node", ROOT / "openclaw-launcher.mjs", "update",
                        "--channel", "stable", "--tag", "latest",
                        "--dry-run" if args.check else "--yes"], env=env, check=True)
        return
    if source != "fork":
        raise SystemExit("Invalid update source")
    with urlopen(f"https://api.github.com/repos/{REPO}/releases/latest", timeout=30) as response:
        latest = json.load(response)
    update(ROOT, latest, args.check)


if __name__ == "__main__":
    main()
