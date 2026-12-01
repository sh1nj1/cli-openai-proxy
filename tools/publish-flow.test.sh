#!/usr/bin/env bash

set -euo pipefail

PROJECT_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REAL_NODE=$(command -v node)
TEST_ROOT=$(mktemp -d)
FAKE_BIN="$TEST_ROOT/bin"
STATE_DIR="$TEST_ROOT/state"
REPO_DIR="$TEST_ROOT/repo"
CURRENT_SHA=1111111111111111111111111111111111111111

cleanup() {
  if [ -n "${TEST_ROOT:-}" ] && [ -d "$TEST_ROOT" ]; then
    rm -rf "$TEST_ROOT"
  fi
}
trap cleanup EXIT

mkdir -p "$FAKE_BIN" "$STATE_DIR" "$REPO_DIR"

# State files: head (local HEAD after a bump commit), remote-head (origin/main
# after a pushed bump), tag-<tag> (tag target, empty = CURRENT_SHA),
# published-<version> (gitHead, empty = CURRENT_SHA), release-<tag>, commits.
cat >"$FAKE_BIN/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'git %s\n' "$*" >>"$STATE_DIR/calls"
head_sha() {
  if [ -f "$STATE_DIR/head" ]; then /bin/cat "$STATE_DIR/head"; else printf '%s\n' "$CURRENT_SHA"; fi
}
case "${1:-} ${2:-}" in
  "rev-parse --show-toplevel") printf '%s\n' "$REPO_DIR" ;;
  "rev-parse HEAD") head_sha ;;
  "rev-parse origin/main")
    if [ -f "$STATE_DIR/remote-main-changed" ]; then
      printf '%s\n' 2222222222222222222222222222222222222222
    elif [ -f "$STATE_DIR/remote-head" ]; then
      /bin/cat "$STATE_DIR/remote-head"
    else
      printf '%s\n' "$CURRENT_SHA"
    fi
    ;;
  "branch --show-current") printf '%s\n' main ;;
  "status --porcelain")
    STATUS_CALLS=$(( $(/bin/cat "$STATE_DIR/status-calls" 2>/dev/null || printf 0) + 1 ))
    printf '%s' "$STATUS_CALLS" >"$STATE_DIR/status-calls"
    if [ -f "$STATE_DIR/dirty-status-from" ] &&
      [ "$STATUS_CALLS" -ge "$(/bin/cat "$STATE_DIR/dirty-status-from")" ]; then
      printf ' M src/app.ts\n'
    elif [ -f "$STATE_DIR/dirty-now" ]; then
      printf ' M src/app.ts\n'
    fi
    if [ -f "$STATE_DIR/bumped" ] || [ -f "$STATE_DIR/version-dirty" ]; then
      printf ' M package-lock.json\n M package.json\n'
    fi
    ;;
  "cat-file -e") [ ! -f "$STATE_DIR/missing-published-commit" ] ;;
  "merge-base --is-ancestor") [ ! -f "$STATE_DIR/not-ancestor" ] ;;
  "remote get-url") printf '%s\n' git@github.com:sh1nj1/cli-openai-proxy.git ;;
  "fetch --quiet")
    FETCH_CALLS=$(( $(/bin/cat "$STATE_DIR/fetch-calls" 2>/dev/null || printf 0) + 1 ))
    printf '%s' "$FETCH_CALLS" >"$STATE_DIR/fetch-calls"
    if [ -f "$STATE_DIR/change-remote-on-fetch-call" ] &&
      [ "$FETCH_CALLS" -ge "$(/bin/cat "$STATE_DIR/change-remote-on-fetch-call")" ]; then
      : >"$STATE_DIR/remote-main-changed"
    fi
    ;;
  "show-ref --verify")
    [ -f "$STATE_DIR/tag-${4#refs/tags/}" ]
    ;;
  "rev-list -n")
    TARGET=$(/bin/cat "$STATE_DIR/tag-$4")
    printf '%s\n' "${TARGET:-$CURRENT_SHA}"
    ;;
  "tag -a")
    if [ -n "${6:-}" ]; then printf '%s\n' "$6" >"$STATE_DIR/tag-$3"; else head_sha >"$STATE_DIR/tag-$3"; fi
    ;;
  "log --format=%B")
    [ ! -f "$STATE_DIR/commits" ] || /bin/cat "$STATE_DIR/commits"
    ;;
  "diff --name-only")
    if [ -f "$STATE_DIR/extra-bump-file" ]; then printf 'README.md\n'; fi
    if [ -f "$STATE_DIR/bumped" ]; then printf 'package.json\npackage-lock.json\n'; fi
    ;;
  "commit --quiet")
    if [ -f "$STATE_DIR/fail-commit" ]; then
      # Simulate someone editing a version file while the commit runs.
      if [ -f "$STATE_DIR/edit-version-during-commit" ]; then
        printf '%s\n' '{"name":"cli-openai-proxy","version":"0.2.0","private":true}' >package.json
      fi
      exit 1
    fi
    /bin/rm -f "$STATE_DIR/bumped"
    printf '%s\n' 3333333333333333333333333333333333333333 >"$STATE_DIR/head"
    ;;
  "reset --quiet")
    /bin/rm -f "$STATE_DIR/head" "$STATE_DIR/bumped" "$STATE_DIR/version-dirty"
    : >"$STATE_DIR/rolled-back"
    ;;
  "push origin")
    if [ "${3:-}" = "HEAD:main" ]; then
      # Simulate another process touching the checkout while the push runs.
      [ ! -f "$STATE_DIR/edit-during-push" ] || : >"$STATE_DIR/dirty-now"
      [ ! -f "$STATE_DIR/edit-version-during-push" ] || : >"$STATE_DIR/version-dirty"
      if [ -f "$STATE_DIR/commit-during-push" ]; then
        printf '%s\n' 4444444444444444444444444444444444444444 >"$STATE_DIR/head"
      fi
      [ ! -f "$STATE_DIR/fail-main-push" ]
      head_sha >"$STATE_DIR/remote-head"
    elif [ -f "$STATE_DIR/fail-git-push" ]; then
      /bin/rm "$STATE_DIR/fail-git-push"
      exit 1
    fi
    ;;
  *) printf 'Unexpected git command: %s\n' "$*" >&2; exit 91 ;;
esac
EOF

cat >"$FAKE_BIN/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'npm %s\n' "$*" >>"$STATE_DIR/calls"
case "${1:-}" in
  view)
    VERSION=${2##*@}
    if [ -f "$STATE_DIR/published-$VERSION" ]; then
      if [ -f "$STATE_DIR/registry-warning" ]; then
	printf 'npm warn Unknown project config "legacy-peer-deps"\n' >&2
      fi
      if [ "${3:-}" = "version" ]; then
        printf '%s\n' "$VERSION"
      else
        HEAD=$(/bin/cat "$STATE_DIR/published-$VERSION")
        printf '%s\n' "${HEAD:-$CURRENT_SHA}"
      fi
    else
      if [ -f "$STATE_DIR/registry-error" ]; then
	/bin/cat "$STATE_DIR/registry-error" >&2
      else
	printf 'npm error code E404\n' >&2
      fi
      exit 1
    fi
    ;;
  run|test|audit) ;;
  version)
    node -e '
      const fs = require("fs");
      for (const f of ["package.json", "package-lock.json"]) {
        const j = JSON.parse(fs.readFileSync(f, "utf8"));
        j.version = process.argv[1];
        fs.writeFileSync(f, JSON.stringify(j) + "\n");
      }
    ' "$2"
    : >"$STATE_DIR/bumped"
    ;;
  whoami)
    [ ! -f "$STATE_DIR/fail-npm-whoami" ]
    ;;
  pack)
    if [[ " $* " == *" --json "* ]]; then
      printf '%s\n' '[{"files":[]}]'
    fi
    ;;
  publish)
    VERSION=$(node -p 'require("./package.json").version')
    HEAD=$(git rev-parse HEAD)
    case "$NPM_PUBLISH_MODE" in
      success)
        printf '%s\n' "$HEAD" >"$STATE_DIR/published-$VERSION"
        ;;
      accepted_with_error)
        printf '%s\n' "$HEAD" >"$STATE_DIR/published-$VERSION"
        exit 1
        ;;
      failure)
        exit 1
        ;;
      *)
        printf 'Unknown NPM_PUBLISH_MODE: %s\n' "$NPM_PUBLISH_MODE" >&2
        exit 92
        ;;
    esac
    ;;
  *) printf 'Unexpected npm command: %s\n' "$*" >&2; exit 93 ;;
esac
EOF

cat >"$FAKE_BIN/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'gh %s\n' "$*" >>"$STATE_DIR/calls"
case "${1:-} ${2:-}" in
  "auth status") ;;
  "repo view") printf '%s\n' https://github.com/sh1nj1/cli-openai-proxy ;;
  "release view") [ -f "$STATE_DIR/release-$3" ] ;;
  "release create")
    if [ -f "$STATE_DIR/fail-release-create" ]; then
      /bin/rm "$STATE_DIR/fail-release-create"
      exit 1
    fi
    : >"$STATE_DIR/release-$3"
    ;;
  *) printf 'Unexpected gh command: %s\n' "$*" >&2; exit 94 ;;
esac
EOF

cat >"$FAKE_BIN/node" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [ "\${1:-}" = "tools/check-package-contents.mjs" ]; then
  exit 0
fi
exec "$REAL_NODE" "\$@"
EOF

# glibc locales (e.g. en_US.UTF-8) collate while ignoring punctuation, so
# package.json sorts before package-lock.json; BSD/macOS sort does not. Emulate
# glibc unless the C/POSIX locale is forced, so the test behaves the same everywhere.
cat >"$FAKE_BIN/sort" <<EOF
#!/usr/bin/env bash
case "\${LC_ALL:-\${LC_COLLATE:-\${LANG:-C}}}" in
  C|POSIX|C.UTF-8) exec /usr/bin/env LC_ALL=C /usr/bin/sort "\$@" ;;
esac
exec "$REAL_NODE" -e '
  const lines = require("fs").readFileSync(0, "utf8").split("\\n").filter(Boolean);
  const key = (l) => l.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  lines.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  process.stdout.write(lines.map((l) => l + "\\n").join(""));
'
EOF

chmod +x "$FAKE_BIN/git" "$FAKE_BIN/npm" "$FAKE_BIN/gh" "$FAKE_BIN/node" "$FAKE_BIN/sort"

reset_state() {
  find "$STATE_DIR" -mindepth 1 -maxdepth 1 -type f -delete
  printf '%s\n' '{"name":"cli-openai-proxy","version":"0.1.0"}' >"$REPO_DIR/package.json"
  printf '%s\n' '{"version":"0.1.0"}' >"$REPO_DIR/package-lock.json"
}

run_publish() {
  local confirmation=$1
  shift
  set +e
  OUTPUT=$(
    printf '%s\n' "$confirmation" |
      PATH="$FAKE_BIN:$PATH" \
      STATE_DIR="$STATE_DIR" \
      REPO_DIR="$REPO_DIR" \
      CURRENT_SHA="$CURRENT_SHA" \
      NPM_PUBLISH_MODE="${NPM_PUBLISH_MODE:-success}" \
      "$PROJECT_ROOT/publish.sh" "$@" 2>&1
  )
  EXIT_CODE=$?
  set -e
}

assert_success() {
  [ "$EXIT_CODE" -eq 0 ] || {
    printf 'Expected success, got %s:\n%s\n' "$EXIT_CODE" "$OUTPUT" >&2
    exit 1
  }
}

assert_failure() {
  [ "$EXIT_CODE" -ne 0 ] || {
    printf 'Expected failure:\n%s\n' "$OUTPUT" >&2
    exit 1
  }
}

assert_called() {
  local expected=$1
  grep -Fq "$expected" "$STATE_DIR/calls" || {
    printf 'Expected call not found: %s\n' "$expected" >&2
    exit 1
  }
}

assert_not_called() {
  local unexpected=$1
  if grep -Fq "$unexpected" "$STATE_DIR/calls"; then
    printf 'Unexpected call found: %s\n' "$unexpected" >&2
    exit 1
  fi
}

reset_state
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.1.0"
assert_success
assert_called "npm publish --access public"
assert_called "git tag -a v0.1.0"
assert_called "git push origin v0.1.0"
assert_called "gh release create v0.1.0"

reset_state
NPM_PUBLISH_MODE=accepted_with_error
run_publish "publish cli-openai-proxy@0.1.0"
assert_success
assert_called "npm publish --access public"
assert_called "gh release create v0.1.0"
grep -Fq "registry contains this commit; resuming" <<<"$OUTPUT"

reset_state
: >"$STATE_DIR/published-0.1.0"
NPM_PUBLISH_MODE=failure
: >"$STATE_DIR/fail-npm-whoami"
run_publish "finalize cli-openai-proxy@0.1.0"
assert_success
assert_not_called "npm publish"
assert_not_called "npm whoami"
assert_called "git tag -a v0.1.0"
assert_called "gh release create v0.1.0"

reset_state
: >"$STATE_DIR/published-0.1.0"
: >"$STATE_DIR/tag-v0.1.0"
: >"$STATE_DIR/release-v0.1.0"
run_publish ""
assert_success
assert_not_called "npm publish"
assert_not_called "gh release create"

# The tag of a version published from this commit must not point elsewhere.
reset_state
: >"$STATE_DIR/published-0.1.0"
printf '%s\n' 2222222222222222222222222222222222222222 >"$STATE_DIR/tag-v0.1.0"
run_publish ""
assert_failure
grep -Fq "points to" <<<"$OUTPUT"
assert_not_called "npm publish"

# A tag without a published package is an inconsistent state, not a bump.
reset_state
printf '%s\n' 2222222222222222222222222222222222222222 >"$STATE_DIR/tag-v0.1.0"
run_publish ""
assert_failure
grep -Fq "exists, but cli-openai-proxy@0.1.0 is not published" <<<"$OUTPUT"
assert_not_called "npm publish"

# --- Automatic version bump -------------------------------------------------
# 0.1.0 is fully released from an older commit (the reported failure): the
# script bumps, commits, pushes main, and publishes the new version.
released_elsewhere() {
  reset_state
  printf '%s\n' 2222222222222222222222222222222222222222 >"$STATE_DIR/published-0.1.0"
  printf '%s\n' 2222222222222222222222222222222222222222 >"$STATE_DIR/tag-v0.1.0"
  : >"$STATE_DIR/release-v0.1.0"
}

assert_bumped_and_released() {
  local version=$1
  assert_success
  assert_called "npm version ${version} --no-git-tag-version"
  assert_called "git commit --quiet -m chore(release): ${version} -- package.json package-lock.json"
  assert_called "git push origin HEAD:main"
  assert_called "npm publish --access public"
  assert_called "git tag -a v${version}"
  assert_called "gh release create v${version}"
  [ "$(/bin/cat "$STATE_DIR/published-${version}")" = 3333333333333333333333333333333333333333 ]
  [ "$(/bin/cat "$STATE_DIR/tag-v${version}")" = 3333333333333333333333333333333333333333 ]
  [ "$(/bin/cat "$STATE_DIR/remote-head")" = 3333333333333333333333333333333333333333 ]
  [ "$(/bin/cat "$STATE_DIR/tag-v0.1.0")" = 2222222222222222222222222222222222222222 ]
  [ "$("$REAL_NODE" -p "require('$REPO_DIR/package-lock.json').version")" = "$version" ]
}

# Explicit release type argument.
released_elsewhere
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_bumped_and_released 0.2.0

# Explicit version argument.
released_elsewhere
run_publish "publish cli-openai-proxy@1.0.0" 1.0.0
assert_bumped_and_released 1.0.0

# No argument: prompt defaults to the type suggested by commits since release.
released_elsewhere
printf '%s\n' 'fix: keep runs alive' >"$STATE_DIR/commits"
run_publish $'\npublish cli-openai-proxy@0.1.1'
assert_bumped_and_released 0.1.1
assert_called "git log --format=%B 2222222222222222222222222222222222222222..HEAD"

released_elsewhere
printf '%s\n' 'feat(codex): reasoning effort' 'fix: other' >"$STATE_DIR/commits"
run_publish $'\npublish cli-openai-proxy@0.2.0'
assert_bumped_and_released 0.2.0

# Breaking changes suggest a minor bump while the major version is 0.
released_elsewhere
printf '%s\n' 'refactor!: drop legacy route' >"$STATE_DIR/commits"
run_publish $'\npublish cli-openai-proxy@0.2.0'
assert_bumped_and_released 0.2.0

# The prompt answer overrides the suggestion.
released_elsewhere
printf '%s\n' 'feat: something' >"$STATE_DIR/commits"
run_publish $'patch\npublish cli-openai-proxy@0.1.1'
assert_bumped_and_released 0.1.1

# Non-interactive run with no answer must fail before touching anything.
released_elsewhere
run_publish ""
assert_failure
assert_not_called "npm version"
assert_not_called "git commit"
assert_not_called "git push origin HEAD:main"

# Cancelling at the confirmation leaves the repository untouched.
released_elsewhere
run_publish "nope" minor
assert_failure
grep -Fq "Publish cancelled" <<<"$OUTPUT"
assert_not_called "npm version"
assert_not_called "git commit"
assert_not_called "npm publish"

# Invalid or non-increasing versions are rejected before any checks run.
for request in 0.1.0 0.0.9 banana 1.0; do
  released_elsewhere
  run_publish "publish cli-openai-proxy@${request}" "$request"
  assert_failure
  assert_not_called "npm run lint"
  assert_not_called "npm version"
done

# The bump target must not already exist as a tag or npm version.
released_elsewhere
: >"$STATE_DIR/tag-v0.2.0"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "Git tag v0.2.0 already exists" <<<"$OUTPUT"
assert_not_called "npm version"

released_elsewhere
: >"$STATE_DIR/published-0.2.0"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "cli-openai-proxy@0.2.0 is already published" <<<"$OUTPUT"
assert_not_called "npm version"

# A release type is refused when the current version is not released yet, so a
# rerun after a manual bump cannot skip a version.
reset_state
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "is not released yet" <<<"$OUTPUT"
assert_not_called "npm version"

# A rejected main push rolls the bump commit back and publishes nothing.
released_elsewhere
: >"$STATE_DIR/fail-main-push"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "Could not push the version bump" <<<"$OUTPUT"
[ -f "$STATE_DIR/rolled-back" ]
assert_not_called "npm publish"
assert_not_called "git tag -a"

# A bump that touches anything beyond the version files is rolled back.
released_elsewhere
: >"$STATE_DIR/extra-bump-file"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "unexpected files" <<<"$OUTPUT"
[ -f "$STATE_DIR/rolled-back" ]
assert_not_called "git commit"
assert_not_called "npm publish"

# If npm publish fails after the bump was pushed, a plain rerun resumes the new
# version without bumping again.
released_elsewhere
NPM_PUBLISH_MODE=failure
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
[ "$(/bin/cat "$STATE_DIR/remote-head")" = 3333333333333333333333333333333333333333 ]
[ ! -f "$STATE_DIR/published-0.2.0" ]
: >"$STATE_DIR/calls"
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.2.0"
assert_success
assert_not_called "npm version"
assert_called "npm publish --access public"
assert_called "gh release create v0.2.0"
[ "$(/bin/cat "$STATE_DIR/published-0.2.0")" = 3333333333333333333333333333333333333333 ]

reset_state
: >"$STATE_DIR/fail-git-push"
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.1.0"
assert_failure
assert_called "npm publish --access public"
[ -f "$STATE_DIR/published-0.1.0" ]
[ -f "$STATE_DIR/tag-v0.1.0" ]
[ ! -f "$STATE_DIR/release-v0.1.0" ]
: >"$STATE_DIR/fail-npm-whoami"
: >"$STATE_DIR/calls"
NPM_PUBLISH_MODE=failure
run_publish "finalize cli-openai-proxy@0.1.0"
assert_success
assert_not_called "npm publish"
assert_not_called "npm whoami"
assert_called "git push origin v0.1.0"
assert_called "gh release create v0.1.0"

reset_state
: >"$STATE_DIR/fail-release-create"
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.1.0"
assert_failure
assert_called "npm publish --access public"
[ -f "$STATE_DIR/published-0.1.0" ]
[ -f "$STATE_DIR/tag-v0.1.0" ]
[ ! -f "$STATE_DIR/release-v0.1.0" ]
: >"$STATE_DIR/fail-npm-whoami"
: >"$STATE_DIR/calls"
NPM_PUBLISH_MODE=failure
run_publish "finalize cli-openai-proxy@0.1.0"
assert_success
assert_not_called "npm publish"
assert_not_called "npm whoami"
assert_not_called "git tag -a"
assert_called "gh release create v0.1.0"

# A benign npm warning on stderr must not contaminate the successful gitHead value.
reset_state
: >"$STATE_DIR/published-0.1.0"
: >"$STATE_DIR/registry-warning"
NPM_PUBLISH_MODE=failure
run_publish "finalize cli-openai-proxy@0.1.0"
assert_success
assert_not_called "npm publish"
assert_called "gh release create v0.1.0"

# A failed npm lookup must still include stderr in the failure diagnostic.
reset_state
printf '%s\n' "npm error registry unavailable" >"$STATE_DIR/registry-error"
run_publish ""
assert_failure
grep -Fq "npm error registry unavailable" <<<"$OUTPUT"
assert_not_called "npm publish"

# The tree can change while the script waits at the confirmation prompt, so the
# third status check (after confirmation) must abort before npm publish runs.
reset_state
printf '%s\n' 3 >"$STATE_DIR/dirty-status-from"
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.1.0"
assert_failure
grep -Fq "while waiting for confirmation" <<<"$OUTPUT"
assert_not_called "npm publish"

# origin/main can change while checks or confirmation are in progress. The
# second fetch, immediately before publishing, must observe and reject it.
reset_state
printf '%s\n' 2 >"$STATE_DIR/change-remote-on-fetch-call"
NPM_PUBLISH_MODE=success
run_publish "publish cli-openai-proxy@0.1.0"
assert_failure
grep -Fq "origin/main changed while waiting for confirmation" <<<"$OUTPUT"
assert_not_called "npm publish"

# --- Locale-independent bump validation -------------------------------------
# Under en_US.UTF-8, sort places package.json before package-lock.json.
released_elsewhere
LC_ALL=en_US.UTF-8 run_publish "publish cli-openai-proxy@0.2.0" minor
assert_bumped_and_released 0.2.0

# --- Unfinished previous release --------------------------------------------
# 0.1.0 reached npm from 2222 but its tag/release never landed, and main moved
# on. The rerun must finish 0.1.0 on its published commit, not bump past it.
unfinished_elsewhere() {
  reset_state
  printf '%s\n' 2222222222222222222222222222222222222222 >"$STATE_DIR/published-0.1.0"
}

unfinished_elsewhere
run_publish "finalize cli-openai-proxy@0.1.0" minor
assert_success
grep -Fq "Rerun ./publish.sh" <<<"$OUTPUT"
assert_not_called "npm version"
assert_not_called "npm publish"
assert_not_called "npm run lint"
assert_called "git tag -a v0.1.0 -m cli-openai-proxy 0.1.0 2222222222222222222222222222222222222222"
assert_called "git push origin v0.1.0"
assert_called "gh release create v0.1.0 --verify-tag"
[ "$(/bin/cat "$STATE_DIR/tag-v0.1.0")" = 2222222222222222222222222222222222222222 ]
# The follow-up run now bumps normally.
: >"$STATE_DIR/calls"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_bumped_and_released 0.2.0

# Tag created locally but its push failed: reuse it, push, create the release.
unfinished_elsewhere
printf '%s\n' 2222222222222222222222222222222222222222 >"$STATE_DIR/tag-v0.1.0"
run_publish "finalize cli-openai-proxy@0.1.0"
assert_success
assert_not_called "git tag -a"
assert_called "git push origin v0.1.0"
assert_called "gh release create v0.1.0"
assert_not_called "npm version"

# A local tag on a different commit than the published one is a conflict.
unfinished_elsewhere
printf '%s\n' 5555555555555555555555555555555555555555 >"$STATE_DIR/tag-v0.1.0"
run_publish "finalize cli-openai-proxy@0.1.0"
assert_failure
grep -Fq "instead of the published commit" <<<"$OUTPUT"
assert_not_called "git push origin v0.1.0"
assert_not_called "gh release create"

# The published commit must be part of main's history.
unfinished_elsewhere
: >"$STATE_DIR/not-ancestor"
run_publish "finalize cli-openai-proxy@0.1.0"
assert_failure
grep -Fq "which is not on main" <<<"$OUTPUT"
assert_not_called "git tag -a"
assert_not_called "gh release create"

# Declining the finalize confirmation changes nothing.
unfinished_elsewhere
run_publish "nope"
assert_failure
grep -Fq "Publish cancelled" <<<"$OUTPUT"
assert_not_called "git tag -a"
assert_not_called "git push origin"
assert_not_called "gh release create"

# A successful push must still leave the checkout safe to publish.
for concurrent_change in edit-during-push edit-version-during-push commit-during-push; do
  released_elsewhere
  : >"$STATE_DIR/$concurrent_change"
  run_publish "publish cli-openai-proxy@0.2.0" minor
  assert_failure
  case "$concurrent_change" in
    commit-during-push) grep -Fq "HEAD changed while pushing the version bump" <<<"$OUTPUT" ;;
    *) grep -Fq "Working tree changed while pushing the version bump" <<<"$OUTPUT" ;;
  esac
  assert_not_called "git reset"
  assert_not_called "npm publish"
  assert_not_called "git tag -a"
  assert_not_called "gh release create"
done

# --- Rollback never discards concurrent work --------------------------------
released_elsewhere
: >"$STATE_DIR/fail-main-push"
: >"$STATE_DIR/edit-during-push"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "not rolling back so they are kept" <<<"$OUTPUT"
grep -Fq "src/app.ts" <<<"$OUTPUT"
assert_not_called "git reset"
assert_not_called "npm publish"

released_elsewhere
: >"$STATE_DIR/fail-main-push"
: >"$STATE_DIR/commit-during-push"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "HEAD moved to 4444444444444444444444444444444444444444" <<<"$OUTPUT"
assert_not_called "git reset"
assert_not_called "npm publish"

# Edits to the version files themselves are concurrent work too.
released_elsewhere
: >"$STATE_DIR/fail-main-push"
: >"$STATE_DIR/edit-version-during-push"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "not rolling back so they are kept" <<<"$OUTPUT"
grep -Fq "package.json" <<<"$OUTPUT"
assert_not_called "git reset"
assert_not_called "npm publish"

released_elsewhere
: >"$STATE_DIR/fail-commit"
: >"$STATE_DIR/edit-version-during-commit"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "not rolling back so they are kept" <<<"$OUTPUT"
assert_not_called "git reset"
assert_not_called "npm publish"

# A failed commit with only npm version's own edits is still rolled back.
released_elsewhere
: >"$STATE_DIR/fail-commit"
run_publish "publish cli-openai-proxy@0.2.0" minor
assert_failure
grep -Fq "Could not commit the version bump" <<<"$OUTPUT"
[ -f "$STATE_DIR/rolled-back" ]
assert_not_called "npm publish"

echo "publish flow tests passed"
