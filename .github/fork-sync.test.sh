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
change reviewed review-base
change backport backport-base
change whitespace whitespace-base
base=$(change rename-from rename-base)
git switch -qc baseline
change baseline original
original=$(change backport backport-change)
whitespaceOriginal=$(change whitespace "alpha beta")

git clone -q --bare . ../fork
git switch -q main
first=$(change first one)
conflict=$(change shared two)
dependent=$(change shared three)
later=$(change independent four)
reviewed=$(change reviewed upstream-review)
change backport backport-change
git commit -q --amend -m "exact backport" -m "(cherry picked from commit $original)"
backport=$(git rev-parse HEAD)
change whitespace "alpha  beta"
git commit -q --amend -m "different whitespace backport" -m "(cherry picked from commit $whitespaceOriginal)"
whitespace=$(git rev-parse HEAD)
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
git switch -qc develop
change same five
change covered final
change reviewed fork-reviewed
change backport fork-backport
change whitespace fork-whitespace
git rm -q removed
git commit -qm deleted
git mv rename-from rename-to
git commit -qm renamed
fork=$(change shared fork)
git push -q origin HEAD
cd ..
# Same fetch as native action: exact shallow tip, then ancestry only, without unrelated tags/refs.
git clone -q --depth=1 --no-tags --branch develop "file://$tmp/fork" runner-shallow
cd runner-shallow
git checkout -q --detach
test "$(git rev-parse --is-shallow-repository)" = true
git fetch -q --unshallow --no-tags origin "$fork"
test "$(git rev-parse --is-shallow-repository)" = false
test "$(git rev-parse HEAD)" = "$fork"
git merge-base --is-ancestor "$base" HEAD
test -z "$(git for-each-ref refs/tags)"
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
state() { git --git-dir=../fork log -1 --format=%B refs/notes/omw/sync-state; }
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
c,d,m,w,same,empty,merge,first,base,covered,removed,reviewed,backport,original,whitespace=sys.argv[1:]
assert s["complete"] and s["beta"].startswith("2026.12.24-beta.")
assert s["pending"]=={c:"conflict",d:"conflict",w:"workflow-permission",reviewed:"conflict",whitespace:"conflict"}
r=s["results"]
assert (r[same],r[empty],r[merge])==("already-applied","empty","merge-parents")
assert r[covered] == r[removed] == "already-at-upstream-tip"
assert r[backport] == "already-integrated-origin:"+original
builds=json.loads(open("../out").readline().split("=",1)[1])
assert builds==subprocess.check_output(["git","rev-list","--reverse",base+"..HEAD"],text=True).split()
assert r[m] in builds
assert builds[0]==r[first] and builds[-1]==s["tip"]
' "$conflict" "$dependent" "$special" "$workflow" "$same" "$empty" "$merge" "$first" "$fork" "$covered" "$removed" "$reviewed" "$backport" "$original" "$whitespace"
test -z "$(git --git-dir=../fork ls-tree refs/notes/omw/sync-state)"
# Migrate an existing checkpoint without rewriting or deleting legacy history.
checkpoint=$(git --git-dir=../fork rev-parse refs/notes/omw/sync-state)
git --git-dir=../fork update-ref refs/heads/omw/sync-state "$checkpoint"
git --git-dir=../fork update-ref -d refs/notes/omw/sync-state "$checkpoint"
sync_run
test "$(git --git-dir=../fork rev-parse refs/notes/omw/sync-state)" = "$checkpoint"
test "$(git --git-dir=../fork rev-parse refs/heads/omw/sync-state)" = "$checkpoint"
python3 - "$tmp/trusted.py" "$renamed" "$backport" "$base" <<'PYTEST'
import json,runpy,subprocess,sys
scope=runpy.run_path(sys.argv[1]); judge=scope["already_at_upstream_tip"]
state=json.loads(subprocess.check_output(["git","--git-dir=../fork","log","-1","--format=%B","refs/notes/omw/sync-state"],text=True))
sha=sys.argv[2]; parents=subprocess.check_output(["git","show","-s","--format=%P",sha],text=True).split()
assert judge(sha,parents,state["upstream"])
backport,not_ancestor=sys.argv[3:]; parents=subprocess.check_output(["git","show","-s","--format=%P",backport],text=True).split()
assert scope["integrated_original"](backport,parents,not_ancestor) is None
PYTEST
before=$(state)
sync_run
grep -qx 'commits=\[\]' "$GITHUB_OUTPUT"
grep -qx "tip=$(git rev-parse HEAD)" "$GITHUB_OUTPUT"
test "$before" = "$(state)"
# Native bot-authored upstream marker cannot clear a held conflict; developer review can.
GIT_COMMITTER_EMAIL=41898282+github-actions[bot]@users.noreply.github.com git commit -q --allow-empty -m "untrusted upstream marker" --trailer "Upstream-Resolved: $conflict"
git commit -q --allow-empty -m "Reviewed divergent compatible implementation (fixture)" --trailer "Upstream-Resolved: $reviewed" --trailer "Upstream-Resolved: 1111111111111111111111111111111111111111"
reviewCommit=$(git rev-parse HEAD)
git push -q origin HEAD:develop
sync_run
test "$(cat reviewed)" = fork-reviewed
test "$(cat backport)" = fork-backport
test "$(cat whitespace)" = fork-whitespace
state | python3 -c 'import json,sys;s=json.load(sys.stdin);c,r,review=sys.argv[1:];assert s["pending"][c]=="conflict";assert r not in s["pending"];assert s["results"][r]=="reviewed-resolution:"+review;assert "1111111111111111111111111111111111111111" not in s["results"]' "$conflict" "$reviewed" "$reviewCommit"
mkdir -p .github/workflows
change .github/workflows/test.yml ten
change shared two
git push -q origin HEAD:develop
sync_run
test "$(cat shared)" = three
test -z "$(git status --porcelain)"
state | python3 -c 'import json,sys;s=json.load(sys.stdin);assert s["pending"]=={sys.argv[2]:"conflict"} and s["results"][sys.argv[1]]=="already-applied"' "$conflict" "$whitespace"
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
git clone -q -b develop ../fork ../other
(cd ../other && change race winner && git push -q)
(cd ../upstream && change race2 loser)
if sync_run 2>../race.log; then exit 1; fi
grep -F "atomic push failed" ../race.log || { cat ../race.log; exit 1; }
test "$before" = "$(state)"
test "$(git --git-dir=../fork show develop:race)" = winner
test ! -s "$GITHUB_OUTPUT"
echo PASS
