"""Run only in a disposable detached checkout. Publish the two refs atomically."""

import json
import os
import re
import subprocess
import sys

CHANNEL = "refs/heads/omw/develop"
STATE = "refs/heads/omw/sync-state"
WORKFLOWS = ".github/workflows"


def git(*args, check=True):
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", *args],
                          check=check, stdout=subprocess.PIPE)


def read(*args):
    return git(*args).stdout.decode().strip()


def oid(value):
    if not re.fullmatch("[0-9a-f]{40}", value):
        raise ValueError("Invalid commit ID")
    return value


def pick(sha, parents):
    if git("merge-base", "--is-ancestor", sha, "HEAD", check=False).returncode == 0:
        return "already-integrated"
    source = sha
    mainline = []
    if len(parents) == 2:
        result = git("merge-tree", "--write-tree", *parents, check=False)
        if result.returncode == 0:
            automatic = oid(result.stdout.decode().strip())
            actual = read("rev-parse", sha+"^{tree}")
            if automatic == actual:
                return "merge-parents"
            baseline = read("commit-tree", automatic, "-m", "Automatic merge")
            source = read("commit-tree", actual, "-p", baseline, "-m", "Merge resolution")
        elif result.returncode != 1:
            raise RuntimeError("Cannot reconstruct merge")
    if len(parents) > 1 and source == sha:
        mainline = ["-m", "1"]
        if read("rev-parse", parents[0]+"^{tree}") == read("rev-parse", sha+"^{tree}"):
            return "unrepresentable-merge"
    elif len(parents) < 2:
        if not read("diff-tree", "--root", "--no-commit-id", "-r", sha):
            return "empty"
    result = git("cherry-pick", "-x", *mainline, source, check=False)
    staged = read("write-tree") if not git("ls-files", "-u", "-z").stdout else None
    if result.returncode:
        if result.returncode != 1:
            raise RuntimeError("Cherry-pick failed outside conflict handling")
        if read("rev-parse", "CHERRY_PICK_HEAD") != source:
            raise RuntimeError("Unexpected cherry-pick failure")
        if staged and staged != read("rev-parse", "HEAD^{tree}"):
            raise RuntimeError("Unexpected staged changes")
        git("cherry-pick", "--abort")
        return "already-applied" if staged else "conflict"
    if read("diff", "--name-only", "HEAD^", "HEAD", "--", WORKFLOWS):
        git("reset", "--hard", "HEAD^")
        return "workflow-permission"
    if source != sha:
        git("commit", "--amend", "-C", sha, "--trailer", "Upstream-Commit: "+sha)
    return read("rev-parse", "HEAD")


def already_at_upstream_tip(sha, parents, tip):
    """Every path changed by this commit is already byte-identical at the selected beta tip.

    Include every merge parent and both sides of renames (no rename detection), and treat
    missing paths as absent in both trees. Never infer this from an approximate patch match.
    """
    paths = set()
    for parent in parents or [None]:
        args = ["diff-tree", "-r", "--no-commit-id", "--name-only", "--no-renames", "-z"]
        args += [parent, sha] if parent else ["--root", sha]
        paths.update(item for item in git(*args).stdout.split(b"\0") if item)
    if not paths:
        return False
    # Keep pathspecs literal and argv bounded even for a large merge/release commit.
    names = [os.fsdecode(item) for item in sorted(paths)]
    for i in range(0, len(names), 128):
        batch = names[i:i + 128]
        args = ["--literal-pathspecs", "ls-tree", "-r", "-z"]
        if git(*args, "HEAD", "--", *batch).stdout != git(*args, tip, "--", *batch).stdout:
            return False
    return True


def exact_commit_delta(sha, parent):
    args = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", "--no-color"]
    patch = git(*args, parent, sha).stdout
    patch_id = subprocess.check_output(["git", "patch-id", "--stable"], input=patch).split()
    if len(patch_id) != 2:
        return None
    paths = git("diff", "--no-renames", "--name-status", "-z", parent, sha).stdout
    # Patch-id ignores whitespace. Compare exact zero-context changed lines and file/mode
    # metadata too; only line positions and object IDs from surrounding unchanged data differ.
    exact = []
    for line in git(*args, "--unified=0", parent, sha).stdout.splitlines(keepends=True):
        if line.startswith(b"index "):
            parts = line.strip().split()
            exact.append(b"index " + (parts[2] if len(parts) == 3 else b"") + b"\n")
        elif line.startswith(b"@@ "):
            exact.append(b"@@\n")
        else:
            exact.append(line)
    return (patch_id[0], paths, b"".join(exact))


def integrated_original(sha, parents, canonical):
    if len(parents) != 1:
        return None
    candidates = re.findall(r"^\(cherry picked from commit ([0-9a-f]{40})\)$",
                            read("show", "-s", "--format=%B", sha), re.MULTILINE)
    for original in candidates:
        if original == sha or git("cat-file", "-e", original+"^{commit}", check=False).returncode:
            continue
        if git("merge-base", "--is-ancestor", original, canonical, check=False).returncode:
            continue
        ancestors = read("show", "-s", "--format=%P", original).split()
        if len(ancestors) != 1:
            continue
        delta = exact_commit_delta(sha, parents[0])
        if delta is not None and delta == exact_commit_delta(original, ancestors[0]):
            return original
    return None


def reviewed_resolutions(previous_tip, start, pending):
    """Canonical human-reviewed conflict resolutions, not upstream commit messages."""
    if not pending or previous_tip == start:
        return {}
    resolved = {}
    commits = read("log", "--first-parent", "--format=%H", "--grep=^Upstream-Resolved: ",
                   oid(previous_tip)+".."+oid(start)).splitlines()
    for commit in commits:
        if read("show", "-s", "--format=%ce", oid(commit)) == "41898282+github-actions[bot]@users.noreply.github.com":
            continue
        message = git("show", "-s", "--format=%B", commit).stdout
        trailers = subprocess.check_output(["git", "interpret-trailers", "--parse"], input=message)
        for line in trailers.decode().splitlines():
            match = re.fullmatch(r"Upstream-Resolved: ([0-9a-f]{40})", line)
            if match and match.group(1) in pending:
                resolved.setdefault(match.group(1), commit)
    return resolved


def main(base, upstream, beta):
    if not re.fullmatch(r"\d{4}\.\d+\.\d+-beta\.\d+", beta):
        raise ValueError("Expected an official beta version")
    start = read("rev-parse", "HEAD")
    if git("symbolic-ref", "-q", "HEAD", check=False).returncode != 1 or read("status", "--porcelain"):
        raise RuntimeError("Expected a clean detached runner")
    git("merge-base", "--is-ancestor", oid(base), start)
    previous = read("ls-remote", "origin", STATE)
    parent = []
    state = dict(frontier=[base], pending={}, tip=start)
    if previous:
        old = oid(previous.split()[0])
        git("fetch", "--no-tags", "origin", STATE)
        if read("rev-parse", "FETCH_HEAD") != old:
            raise RuntimeError("Concurrent sync")
        parent = ["-p", old]
        state = json.loads(read("show", "-s", "--format=%B", old))
        git("merge-base", "--is-ancestor", oid(state["tip"]), start)
    git("fetch", "--no-tags", upstream, "refs/tags/v"+beta)
    tip = oid(read("rev-parse", "FETCH_HEAD^{commit}"))
    if json.loads(read("show", tip+":package.json"))["version"] != beta:
        raise ValueError("Beta tag and source manifest disagree")
    git("merge-base", base, tip)
    if state.get("beta") == beta and state["upstream"] != tip:
        raise ValueError("Beta tag moved")
    frontier = set(map(oid, state["frontier"]))
    new = read("rev-list", "--topo-order", "--reverse", tip, "--not", *sorted(frontier)).splitlines()
    pending = dict(state["pending"])
    reviewed = reviewed_resolutions(state["tip"], start, pending)
    results = {}
    builds = []
    for sha in [*pending, *new[:200]]:
        if len(builds) == 200:
            break
        parents = read("show", "-s", "--format=%P", oid(sha)).split()
        status = "reviewed-resolution:"+reviewed[sha] if sha in reviewed else pick(sha, parents)
        if status == "conflict":
            if already_at_upstream_tip(sha, parents, tip):
                status = "already-at-upstream-tip"
            else:
                original = integrated_original(sha, parents, start)
                if original:
                    status = "already-integrated-origin:"+original
        print(sha, status)
        results[sha] = status
        if sha not in pending:
            frontier.difference_update(parents)
            frontier.add(sha)
        if status in ("conflict", "unrepresentable-merge", "workflow-permission"):
            pending[sha] = status
        else:
            pending.pop(sha, None)
        if len(status) == 40:
            builds.append(status)
    for sha, reason in pending.items():
        if reason == "workflow-permission":
            print(f"::warning::{sha} needs a workflow-authorized push. Retrying next sync.")
        elif reason == "unrepresentable-merge":
            print(f"::warning::{sha} has no isolated merge delta. Retrying next sync.")
    complete = not read("rev-list", "-1", tip, "--not", *sorted(frontier))
    if not new and not builds and pending == state["pending"] and state.get("beta") == beta:
        return
    record = dict(frontier=sorted(frontier), pending=pending, tip=read("rev-parse", "HEAD"),
                  upstream=tip, beta=beta, complete=complete, results=results)
    tree = subprocess.check_output(["git", "mktree"], input=b"").decode().strip()
    checkpoint = subprocess.check_output(
        ["git", "commit-tree", tree, *parent], input=json.dumps(record), text=True
    ).strip()
    refs = [checkpoint+":"+STATE]
    if builds:
        refs.append("HEAD:"+CHANNEL)
    git("push", "--atomic", "origin", *refs)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        if complete and not builds and state.get("complete") is False:
            builds.append(record["tip"])
        print("commits="+json.dumps(builds), file=output)
        print("tip="+record["tip"], file=output)


if __name__ == "__main__":
    main(*sys.argv[1:])
