#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
blob=$(awk '/git cat-file blob/ {print $4}' .github/workflows/fork-build.yml)
test "$blob" = "$(git hash-object .github/fork-sync.py)"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git cat-file blob "$blob" > "$tmp/trusted.py"
cd "$tmp"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GITHUB_OUTPUT="$tmp/out"
export GIT_AUTHOR_NAME=Author GIT_AUTHOR_EMAIL=a@example.org
export GIT_COMMITTER_NAME=Bot GIT_COMMITTER_EMAIL=b@example.org
git init -q -b main upstream
cd upstream
change() {
  echo "$2" > "$1"
  git add "$1"
  git commit -qm "$2"
  git rev-parse HEAD
}
echo '{"version":"2026.12.24-beta.3"}' > package.json
git add package.json
change shared base
change covered covered-base
change removed removed-base
base=$(change rename-from rename-base)
git switch -qc baseline
change baseline original

git clone -q --bare . ../fork
git switch -q main
first=$(change first one)
conflict=$(change shared two)
dependent=$(change shared three)
later=$(change independent four)
same=$(change same five)
covered=$(change covered intermediate)
change covered final
removed=$(change removed intermediate)
git rm -q removed
git commit -qm deleted
git mv rename-from rename-to
git commit -qm renamed
renamed=$(git rev-parse HEAD)
git commit -q --allow-empty -m empty
empty=$(git rev-parse HEAD)
git switch -qc side
side=$(change side six)
git switch -q main
change other seven
git merge -q --no-ff side -m merge
merge=$(git rev-parse HEAD)
git switch -qc extra
change extra eight
git switch -q main
git merge -q --no-ff --no-commit extra
special=$(change special nine)
mkdir -p .github/workflows
workflow=$(change .github/workflows/test.yml ten)
change .github/fork-sync.py 'raise SystemExit(99)'
change after eleven
cd ..
git clone -q fork runner
cd runner
git switch -qc omw/develop
change same five
change covered final
git rm -q removed
git commit -qm deleted
git mv rename-from rename-to
git commit -qm renamed
fork=$(change shared fork)
git push -q origin HEAD
git checkout -q --detach
sync_run() {
  : > "$GITHUB_OUTPUT"
  local version
  version=$(git -C ../upstream tag --points-at HEAD | sed 's/^v//')
  version=${version:-2026.12.24-beta.$(git -C ../upstream rev-list --count HEAD)}
  if ! git -C ../upstream rev-parse -q --verify "refs/tags/v$version" >/dev/null; then
    (cd ../upstream && change package.json "{\"version\":\"$version\"}" && git tag "v$version")
  fi
  python3 -I - "$base" "$tmp/upstream" "$version" < "$tmp/trusted.py"
}
if python3 -I - "$base" "$tmp/upstream" 2026.12.24-nightly.1 < "$tmp/trusted.py" 2>../bad; then exit 1; fi
grep -q "Expected an official beta" ../bad
state() { git --git-dir=../fork log -1 --format=%B omw/sync-state; }
sync_run
test "$(cat shared)" = fork
test "$(cat independent)" = four
test "$(cat side)" = six
test "$(cat special)" = nine
test "$(cat after)" = eleven
test "$(cat covered)" = final
test ! -e removed
test ! -e rename-from
test "$(cat rename-to)" = rename-base
test -e .github/fork-sync.py
git log --format=%B | grep -F "Upstream-Commit: $special"
test ! -e .github/workflows/test.yml
git merge-base --is-ancestor "$fork" HEAD
test "$(git log -1 --format=%an)" = Author
git log --format=%B | grep -F "$later"
state | python3 -c '
import json,sys,subprocess
s=json.load(sys.stdin)
c,d,m,w,same,empty,merge,first,base,covered,removed=sys.argv[1:]
assert s["complete"] and s["beta"].startswith("2026.12.24-beta.")
assert s["pending"]=={c:"conflict",d:"conflict",w:"workflow-permission"}
r=s["results"]
assert (r[same],r[empty],r[merge])==("already-applied","empty","merge-parents")
assert r[covered] == r[removed] == "already-at-upstream-tip"
builds=json.loads(open("../out").readline().split("=",1)[1])
assert builds==subprocess.check_output(["git","rev-list","--reverse",base+"..HEAD"],text=True).split()
assert r[m] in builds
assert builds[0]==r[first] and builds[-1]==s["tip"]
' "$conflict" "$dependent" "$special" "$workflow" "$same" "$empty" "$merge" "$first" "$fork" "$covered" "$removed"
test -z "$(git --git-dir=../fork ls-tree omw/sync-state)"
python3 - "$tmp/trusted.py" "$renamed" <<'PYTEST'
import json,runpy,subprocess,sys
scope=runpy.run_path(sys.argv[1]); judge=scope["already_at_upstream_tip"]
state=json.loads(subprocess.check_output(["git","--git-dir=../fork","log","-1","--format=%B","omw/sync-state"],text=True))
sha=sys.argv[2]; parents=subprocess.check_output(["git","show","-s","--format=%P",sha],text=True).split()
assert judge(sha,parents,state["upstream"])
PYTEST
before=$(state)
sync_run
test ! -s "$GITHUB_OUTPUT"
test "$before" = "$(state)"
mkdir -p .github/workflows
change .github/workflows/test.yml ten
change shared two
git push -q origin HEAD:omw/develop
sync_run
test "$(cat shared)" = three
test -z "$(git status --porcelain)"
state | python3 -c 'import json,sys;s=json.load(sys.stdin);assert not s["pending"] and s["results"][sys.argv[1]]=="already-applied"' "$conflict"
(
  cd ../upstream
  change resolution ancestor
  git switch -qc divergent
  change resolution side
  git switch -q main
  change resolution main
  if git merge --no-ff divergent -m divergent; then exit 1; fi
  change resolution resolved
)
resolved=$(git -C ../upstream rev-parse HEAD)
sync_run
test "$(cat resolution)" = resolved
git log --format=%B | grep -F "$resolved"
before=$(state)
git clone -q -b omw/develop ../fork ../other
(cd ../other && change race winner && git push -q)
(cd ../upstream && change race2 loser)
if sync_run 2>../race.log; then exit 1; fi
grep -F "atomic push failed" ../race.log || { cat ../race.log; exit 1; }
test "$before" = "$(state)"
test "$(git --git-dir=../fork show omw/develop:race)" = winner
test ! -s "$GITHUB_OUTPUT"
echo PASS
