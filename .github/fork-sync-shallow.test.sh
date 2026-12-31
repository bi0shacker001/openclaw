#!/usr/bin/env bash
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_AUTHOR_NAME=Author GIT_AUTHOR_EMAIL=a@test GIT_COMMITTER_NAME=Bot GIT_COMMITTER_EMAIL=b@test GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GITHUB_OUTPUT="$work/out"
git init -q -b main "$work/upstream"
cd "$work/upstream"
python3 - <<'PY' | git fast-import --quiet
import sys
f=sys.stdout.buffer
p=b'{"version":"2026.12.24-beta.3"}\n'; f.write(b'blob\nmark :1\ndata '+str(len(p)).encode()+b'\n'+p+b'\n')
for i in range(2,2302):
 msg=f'common {i}'.encode()
 f.write(b'commit refs/heads/main\nmark :'+str(i).encode()+b'\ncommitter Author <a@test> '+str(1600000000+i).encode()+b' +0000\ndata '+str(len(msg)).encode()+b'\n'+msg+b'\n')
 if i==2: f.write(b'M 100644 :1 package.json\n')
 f.write(b'\n')
f.write(b'done\n')
PY
base=$(git rev-parse HEAD~10)
git switch -qc develop
echo fork > fork; git add fork; git commit -qm fork
fork=$(git rev-parse HEAD)
git clone -q --bare --single-branch --branch develop . "$work/fork"
git switch -q main
echo official > official; git add official; git commit -qm official
git tag v2026.12.24-beta.3
official=$(git rev-parse HEAD)
git clone -q --depth=1 --branch develop "file://$work/fork" "$work/runner"
cd "$work/runner"; git switch -q --detach
git fetch --deepen=64 --no-tags origin "$fork"
git merge-base --is-ancestor "$base" HEAD
python3 -I "$here/fork-sync.py" "$base" "file://$work/upstream" 2026.12.24-beta.3
# Still shallow after native reconciliation, exact new upstream content and atomic refs.
test "$(git rev-parse --is-shallow-repository)" = true
test "$(git rev-list --count HEAD)" -lt 2300
test "$(cat official)" = official
test "$(cat fork)" = fork
state=$(git --git-dir="$work/fork" log -1 --format=%B refs/notes/omw/sync-state)
python3 - "$state" "$official" "$(git rev-parse HEAD)" <<'PY'
import json,sys
s=json.loads(sys.argv[1]); assert s['complete'] and s['upstream']==sys.argv[2] and s['tip']==sys.argv[3] and not s['pending']
assert len(s['results'])==11 and list(s['results'].values()).count('already-integrated')==10
PY
checkpoint=$(git --git-dir="$work/fork" rev-parse refs/notes/omw/sync-state)
remote=$(git --git-dir="$work/fork" rev-parse develop)
# Disconnected next official tag must never be treated as a complete frontier.
(cd "$work/upstream"; git switch -q --orphan disconnected; echo '{"version":"2026.12.24-beta.4"}' > package.json; git add package.json; git commit -qm disconnected; git tag v2026.12.24-beta.4)
: > "$GITHUB_OUTPUT"
if python3 -I "$here/fork-sync.py" "$base" "file://$work/upstream" 2026.12.24-beta.4; then echo 'incorrectly accepted disconnected source';exit 1;fi
test "$checkpoint" = "$(git --git-dir="$work/fork" rev-parse refs/notes/omw/sync-state)"
test "$remote" = "$(git --git-dir="$work/fork" rev-parse develop)"
test ! -s "$GITHUB_OUTPUT"
echo 'PASS: bounded history remains shallow; complete exact frontier and atomic source preserved; disconnected traversal fails without changing either remote ref.'
# A common ancestor alone isn't sufficient: a merge side may still cut off new source history.
# Construct an actual Git graph and mark one side shallow, while first-parent ancestry remains.
graph="$work/graph"; git init -q -b main "$graph"; cd "$graph"
git commit -qm base --allow-empty; graphBase=$(git rev-parse HEAD)
git switch -qc side; echo older > side; git add side; git commit -qm older; older=$(git rev-parse HEAD)
echo later > side; git add side; git commit -qm later; boundary=$(git rev-parse HEAD)
git switch -q main; echo main > main; git add main; git commit -qm main
git merge -q --no-ff side -m merge; merge=$(git rev-parse HEAD)
printf '%s\n' "$boundary" > .git/shallow
git merge-base --is-ancestor "$graphBase" "$merge"
python3 - "$here/fork-sync.py" "$graphBase" "$merge" "$boundary" "$older" <<'PY'
import runpy,sys
m=runpy.run_path(sys.argv[1]); b,t,c,o=sys.argv[2:]; new=m['complete_new_commits']
assert m['shallow_oids']()=={c}
assert new(t,[b]) is None, 'must not certify a new shallow merge side'
assert new(t,[b,c]) is not None, 'previously processed frontier may safely exclude its cut'
open('.git/shallow','w').close()
assert o in new(t,[b]), 'full proof includes formerly hidden side commit'
PY
echo 'PASS: real shallow merge-side cut rejected despite valid common ancestor; only previously excluded frontier is safe.'
