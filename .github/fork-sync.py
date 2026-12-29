"""Run only in a disposable detached checkout. Publish the two refs atomically."""

import json
import os
import re
import subprocess
import sys

CHANNEL = "refs/heads/omw/develop"
STATE = "refs/heads/omw/sync-state"
PROTECTED = [".github/workflows", ".github/fork-sync.py"]


def git(*args, check=True):
    return subprocess.run(["git", "-c", "core.hooksPath=/dev/null", *args],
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
    if len(parents) > 1:
        if len(parents) == 2:
            result = git("merge-tree", "--write-tree", *parents, check=False)
            if result.returncode == 0 and result.stdout.strip().decode() == read("rev-parse", sha+"^{tree}"):
                return "merge-parents"
        return "review-merge"
    if not read("diff-tree", "--root", "--no-commit-id", "-r", sha):
        return "empty"
    if read("diff-tree", "--root", "--no-commit-id", "-r", sha, "--", *PROTECTED):
        return "review-workflow"
    result = git("cherry-pick", "-x", sha, check=False)
    staged = read("write-tree") if not git("ls-files", "-u", "-z").stdout else None
    if result.returncode:
        if result.returncode != 1:
            raise RuntimeError("Cherry-pick failed outside conflict handling")
        if read("rev-parse", "CHERRY_PICK_HEAD") != sha:
            raise RuntimeError("Unexpected cherry-pick failure")
        if staged and staged != read("rev-parse", "HEAD^{tree}"):
            raise RuntimeError("Unexpected staged changes")
        git("cherry-pick", "--abort")
        return "already-applied" if staged else "conflict"
    if read("diff", "--name-only", "HEAD^", "HEAD", "--", *PROTECTED):
        git("reset", "--hard", "HEAD^")
        return "review-workflow"
    return read("rev-parse", "HEAD")


def main(base, upstream):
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
    git("fetch", "--no-tags", upstream, "refs/heads/main")
    tip = read("rev-parse", "FETCH_HEAD")
    frontier = set(map(oid, state["frontier"]))
    for sha in frontier:
        git("merge-base", "--is-ancestor", sha, tip)
    new = read("rev-list", "--topo-order", "--reverse", tip, "--not", *sorted(frontier)).splitlines()
    pending = dict(state["pending"])
    results = {}
    builds = []
    for sha in [*pending, *new[:200]]:
        if len(builds) == 200:
            break
        parents = read("show", "-s", "--format=%P", oid(sha)).split()
        status = pick(sha, parents)
        print(sha, status)
        results[sha] = status
        if sha not in pending:
            frontier.difference_update(parents)
            frontier.add(sha)
        if status in ("conflict", "review-merge", "review-workflow"):
            pending[sha] = status
        else:
            pending.pop(sha, None)
        if len(status) == 40:
            builds.append(status)
    if not new and not builds and pending == state["pending"]:
        return
    record = dict(frontier=sorted(frontier), pending=pending, tip=read("rev-parse", "HEAD"),
                  upstream=tip, results=results)
    tree = subprocess.check_output(["git", "mktree"], input=b"").decode().strip()
    checkpoint = read("commit-tree", tree, *parent, "-m", json.dumps(record))
    refs = [checkpoint+":"+STATE]
    if builds:
        refs.append("HEAD:"+CHANNEL)
    git("push", "--atomic", "origin", *refs)
    with open(os.environ["GITHUB_OUTPUT"], "a") as output:
        print("commits="+json.dumps(builds), file=output)
        print("tip="+record["tip"], file=output)


if __name__ == "__main__":
    main(*sys.argv[1:])
