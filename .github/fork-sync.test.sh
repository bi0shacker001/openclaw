#!/usr/bin/env bash
set -euo pipefail
script=$(realpath "$(dirname "$0")/fork-sync.py")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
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
base=$(change shared base)
git clone -q --bare . ../fork
first=$(change first one)
conflict=$(change shared two)
dependent=$(change shared three)
later=$(change independent four)
same=$(change same five)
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
cd ..
git clone -q fork runner
cd runner
git switch -qc omw/develop
change same five
fork=$(change shared fork)
git push -q origin HEAD
git checkout -q --detach
sync_run() {
  : > "$GITHUB_OUTPUT"
  python3 -I "$script" "$base" "$tmp/upstream"
}
state() { git --git-dir=../fork log -1 --format=%B omw/sync-state; }
sync_run
test "$(cat shared)" = fork
test "$(cat independent)" = four
test "$(cat side)" = six
test ! -e special
test ! -e .github/workflows/test.yml
git merge-base --is-ancestor "$fork" HEAD
test "$(git log -1 --format=%an)" = Author
git log --format=%B | grep -F "$later"
state | python3 -c '
import json,sys,subprocess
s=json.load(sys.stdin)
c,d,m,w,same,empty,merge,first,base=sys.argv[1:]
assert s["pending"]=={c:"conflict",d:"conflict",m:"review-merge",w:"review-workflow"}
r=s["results"]
assert (r[same],r[empty],r[merge])==("already-applied","empty","merge-parents")
builds=json.loads(open("../out").readline().split("=",1)[1])
assert builds==subprocess.check_output(["git","rev-list","--reverse",base+"..HEAD"],text=True).split()
assert builds[0]==r[first] and builds[-1]==s["tip"]
' "$conflict" "$dependent" "$special" "$workflow" "$same" "$empty" "$merge" "$first" "$fork"
test -z "$(git --git-dir=../fork ls-tree omw/sync-state)"
before=$(state)
sync_run
test ! -s "$GITHUB_OUTPUT"
test "$before" = "$(state)"
change shared two
git push -q origin HEAD:omw/develop
sync_run
test "$(cat shared)" = three
test -z "$(git status --porcelain)"
state | python3 -c 'import json,sys;s=json.load(sys.stdin);assert len(s["pending"])==2 and s["results"][sys.argv[1]]=="already-applied"' "$conflict"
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
