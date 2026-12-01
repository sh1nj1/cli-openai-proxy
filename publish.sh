#!/usr/bin/env bash
# Publish cli-openai-proxy from main.
#
#   ./publish.sh                 # publish/resume package.json's version; if that
#                                # version is already released from an older commit,
#                                # ask for a bump (default suggested from commits)
#   ./publish.sh patch|minor|major
#   ./publish.sh 1.2.3           # bump to this exact version, then publish
#
# A bump is committed as "chore(release): X.Y.Z" and pushed to origin/main only
# after every check passes and the release is confirmed, so cancelling or failing
# earlier leaves the repository untouched.

set -Eeuo pipefail

CYAN='\033[0;36m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

fail() {
  echo -e "${RED}Error: $*${NC}" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Required command not found: $1"
}

step() {
  echo ""
  echo -e "${YELLOW}[$1/8] $2${NC}"
}

# npm publish packages the working tree at publish time (prepublishOnly rebuilds),
# so anything validated earlier must still hold right before publishing.
verify_state_unchanged() {
  local when=$1
  [ "$(git rev-parse HEAD)" = "$CURRENT_COMMIT" ] ||
    fail "HEAD changed ${when}."
  [ -z "$(git status --porcelain)" ] ||
    fail "Working tree changed ${when}."
  [ "$(node -p "p = require('./package.json'), p.name + '@' + p.version")" = "${PACKAGE_NAME}@${PACKAGE_VERSION}" ] ||
    fail "package.json name or version changed ${when}."
}

verify_remote_main_unchanged() {
  git fetch --quiet origin main
  [ "$(git rev-parse origin/main)" = "$CURRENT_COMMIT" ] ||
    fail "origin/main changed while waiting for confirmation."
}

usage() {
  sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
}

# Prints the next version for a release type, or validates an explicit version
# as strictly greater than the current one. Pre-release versions are rejected.
compute_release_version() {
  node -e '
    const [current, request] = process.argv.slice(1);
    const parse = (v) => {
      const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(v);
      return m && m.slice(1).map(Number);
    };
    const cur = parse(current);
    if (!cur) { console.error(`Cannot bump non-release version ${current}.`); process.exit(1); }
    let next;
    if (request === "major") next = [cur[0] + 1, 0, 0];
    else if (request === "minor") next = [cur[0], cur[1] + 1, 0];
    else if (request === "patch") next = [cur[0], cur[1], cur[2] + 1];
    else {
      next = parse(request);
      if (!next) { console.error(`Invalid release type or version: ${request}`); process.exit(1); }
      const cmp = next.map((n, i) => n - cur[i]).find((d) => d !== 0) ?? 0;
      if (cmp <= 0) { console.error(`${request} must be greater than ${current}.`); process.exit(1); }
    }
    console.log(next.join("."));
  ' "$1" "$2"
}

# Conventional-commit hint: breaking -> major (minor while 0.x), feat -> minor,
# anything else -> patch. Only a default; the operator can override it.
suggest_release_type() {
  local since=$1 messages
  messages=$(git log --format=%B "${since}..HEAD" 2>/dev/null || true)
  if grep -Eq '^[a-z]+(\([^)]*\))?!:|^BREAKING[ -]CHANGE' <<<"$messages"; then
    if [ "${PACKAGE_VERSION%%.*}" = "0" ]; then echo minor; else echo major; fi
  elif grep -Eq '^feat(\([^)]*\))?:' <<<"$messages"; then
    echo minor
  else
    echo patch
  fi
}

# Undo a failed bump, but only when the repository is still exactly what this
# script produced. Before the bump commit exists, HEAD must be the base and the
# only changes must be the two version files with the exact contents npm version
# wrote. Once the bump commit exists, HEAD must be that commit and the checkout
# must be clean. Anything else (a concurrent edit or commit, including edits to
# the version files) is left in place instead of being discarded by reset --hard.
version_files_checksum() {
  cksum package.json package-lock.json 2>/dev/null || true
}

rollback_bump() {
  local head status unexpected version_changes
  head=$(git rev-parse HEAD)
  status=$(git status --porcelain --untracked-files=all)
  if [ -n "$BUMP_COMMIT" ] && [ "$head" = "$BUMP_COMMIT" ]; then
    unexpected=$status
  elif [ "$head" = "$BASE_COMMIT" ] && [ -z "$BUMP_COMMIT" ]; then
    unexpected=$(grep -Ev '^.. (package\.json|package-lock\.json)$' <<<"$status" || true)
    version_changes=$(grep -E '^.. (package\.json|package-lock\.json)$' <<<"$status" || true)
    if [ -n "$version_changes" ] &&
      { [ -z "$BUMPED_CHECKSUM" ] || [ "$(version_files_checksum)" != "$BUMPED_CHECKSUM" ]; }; then
      unexpected=$(printf '%s\n%s' "$unexpected" "$version_changes" | sed '/^$/d')
    fi
  else
    echo -e "${RED}HEAD moved to ${head} during the bump; not rolling back. Restore main manually.${NC}" >&2
    return 0
  fi
  if [ -n "$unexpected" ]; then
    echo -e "${RED}Changes this script did not make were found; not rolling back so they are kept:${NC}" >&2
    echo "$unexpected" >&2
    return 0
  fi
  git reset --quiet --hard "$BASE_COMMIT"
}

# The registry has PACKAGE_VERSION from an older commit, but its GitHub Release
# is missing (an earlier run failed after npm publish). Finish that release on the
# published commit before any new version is cut, then stop; a rerun bumps.
finalize_previous_release() {
  local published_commit=$1 local_tag_commit confirmation expected
  git cat-file -e "${published_commit}^{commit}" 2>/dev/null ||
    fail "${PACKAGE_NAME}@${PACKAGE_VERSION} was published from ${published_commit}, which is not in this repository."
  git merge-base --is-ancestor "$published_commit" HEAD ||
    fail "${PACKAGE_NAME}@${PACKAGE_VERSION} was published from ${published_commit}, which is not on main."
  if git show-ref --verify --quiet "refs/tags/$TAG"; then
    local_tag_commit=$(git rev-list -n 1 "$TAG")
    [ "$local_tag_commit" = "$published_commit" ] ||
      fail "Git tag $TAG points to $local_tag_commit instead of the published commit ${published_commit}."
  fi
  echo -e "${YELLOW}  ! ${PACKAGE_NAME}@${PACKAGE_VERSION} is on npm (${published_commit:0:7}) but its GitHub Release ${TAG} is missing${NC}"
  echo "  The previous release will be finalized first; rerun ./publish.sh afterwards to release newer commits."
  expected="finalize ${PACKAGE_NAME}@${PACKAGE_VERSION}"
  read -r -p "Type '${expected}' to continue: " confirmation ||
    fail "Interactive confirmation is required."
  [ "$confirmation" = "$expected" ] || fail "Publish cancelled."
  if [ -z "${local_tag_commit:-}" ]; then
    git tag -a "$TAG" -m "${PACKAGE_NAME} ${PACKAGE_VERSION}" "$published_commit"
  fi
  git push origin "$TAG"
  gh release create "$TAG" --verify-tag --generate-notes --title "$TAG"
  echo -e "${GREEN}  ✓ Finalized ${TAG}. Rerun ./publish.sh to release the commits after it.${NC}"
  exit 0
}

case "${1:-}" in
  -h|--help) usage; exit 0 ;;
esac
[ "$#" -le 1 ] || fail "Usage: ./publish.sh [patch|minor|major|X.Y.Z]"
RELEASE_REQUEST=${1:-}

for command in git gh node npm; do
  require_command "$command"
done

REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null) ||
  fail "Run this script inside the cli-openai-proxy repository."
cd "$REPO_ROOT"

PACKAGE_NAME=$(node -p "require('./package.json').name")
PACKAGE_VERSION=$(node -p "require('./package.json').version")
LOCK_VERSION=$(node -p "require('./package-lock.json').version")
TAG="v${PACKAGE_VERSION}"
BRANCH=$(git branch --show-current)
CURRENT_COMMIT=$(git rev-parse HEAD)
BASE_COMMIT=$CURRENT_COMMIT
BUMP_COMMIT=""
BUMPED_CHECKSUM=""
RELEASE_VERSION=$PACKAGE_VERSION
NEEDS_BUMP=false
TAG_COMMIT=""
TAG_EXISTS=false
PUBLISHED=false
RELEASE_EXISTS=false

echo -e "${CYAN}═══════════════════════════════════════════════${NC}"
echo -e "${CYAN}  ${PACKAGE_NAME} — Publish Pipeline${NC}"
echo -e "${CYAN}═══════════════════════════════════════════════${NC}"

step 1 "Validating release state..."
[ "$PACKAGE_VERSION" = "$LOCK_VERSION" ] ||
  fail "package.json (${PACKAGE_VERSION}) and package-lock.json (${LOCK_VERSION}) versions differ."
[ "$BRANCH" = "main" ] || fail "Releases must run from main (current: ${BRANCH:-detached HEAD})."
[ -z "$(git status --porcelain)" ] || fail "Working tree must be clean."
git remote get-url origin >/dev/null 2>&1 || fail "The origin remote is not configured."
git fetch --quiet origin main --tags
[ "$CURRENT_COMMIT" = "$(git rev-parse origin/main)" ] ||
  fail "Local main must exactly match origin/main."
if git show-ref --verify --quiet "refs/tags/$TAG"; then
  TAG_COMMIT=$(git rev-list -n 1 "$TAG")
  [ "$TAG_COMMIT" != "$CURRENT_COMMIT" ] || TAG_EXISTS=true
fi
echo -e "${GREEN}  ✓ main is clean and matches origin/main${NC}"

step 2 "Checking npm registry..."
REGISTRY_ERROR_FILE=$(mktemp)
trap 'rm -f "$REGISTRY_ERROR_FILE"' EXIT
set +e
REGISTRY_RESULT=$(npm view "${PACKAGE_NAME}@${PACKAGE_VERSION}" gitHead 2>"$REGISTRY_ERROR_FILE")
REGISTRY_STATUS=$?
set -e
REGISTRY_ERROR=$(<"$REGISTRY_ERROR_FILE")
rm -f "$REGISTRY_ERROR_FILE"
trap - EXIT
if [ "$REGISTRY_STATUS" -eq 0 ]; then
  [ -n "$REGISTRY_RESULT" ] ||
    fail "${PACKAGE_NAME}@${PACKAGE_VERSION} is published without verifiable gitHead metadata."
  if [ "$REGISTRY_RESULT" = "$CURRENT_COMMIT" ]; then
    PUBLISHED=true
    echo -e "${GREEN}  ✓ npm package already matches this commit; missing release steps can resume${NC}"
  else
    # This version shipped from an older commit; release the new commits under a new version.
    NEEDS_BUMP=true
    echo -e "${GREEN}  ✓ ${PACKAGE_NAME}@${PACKAGE_VERSION} was released from ${REGISTRY_RESULT:0:7}; a version bump is required${NC}"
  fi
else
  if [[ "$REGISTRY_ERROR" != *"E404"* ]] && [[ "$REGISTRY_ERROR" != *"is not in this registry"* ]]; then
    fail "Could not verify the npm version is unpublished:\n${REGISTRY_ERROR}"
  fi
  [ -z "$TAG_COMMIT" ] ||
    fail "Git tag $TAG exists, but ${PACKAGE_NAME}@${PACKAGE_VERSION} is not published."
  echo -e "${GREEN}  ✓ ${PACKAGE_NAME}@${PACKAGE_VERSION} is available${NC}"
fi

if [ "$NEEDS_BUMP" = true ]; then
  # Only bump past a version whose release is complete; otherwise a rerun after
  # new commits landed would silently abandon the unfinished tag/release.
  gh auth status >/dev/null 2>&1 || fail "Authenticate GitHub CLI with: gh auth login"
  if ! gh release view "$TAG" >/dev/null 2>&1; then
    finalize_previous_release "$REGISTRY_RESULT"
  fi
  if [ -z "$RELEASE_REQUEST" ]; then
    SUGGESTED_TYPE=$(suggest_release_type "$REGISTRY_RESULT")
    if ! read -r -p "Release type [patch/minor/major/X.Y.Z] (default: ${SUGGESTED_TYPE}): " RELEASE_REQUEST; then
      fail "Pass the release type as an argument: ./publish.sh [patch|minor|major|X.Y.Z]"
    fi
    RELEASE_REQUEST=${RELEASE_REQUEST:-$SUGGESTED_TYPE}
  fi
  RELEASE_VERSION=$(compute_release_version "$PACKAGE_VERSION" "$RELEASE_REQUEST") ||
    fail "Could not determine the release version."
  TAG="v${RELEASE_VERSION}"
  ! git show-ref --verify --quiet "refs/tags/$TAG" ||
    fail "Git tag $TAG already exists; choose another version."
  set +e
  BUMP_REGISTRY_RESULT=$(npm view "${PACKAGE_NAME}@${RELEASE_VERSION}" version 2>&1)
  BUMP_REGISTRY_STATUS=$?
  set -e
  if [ "$BUMP_REGISTRY_STATUS" -eq 0 ]; then
    fail "${PACKAGE_NAME}@${RELEASE_VERSION} is already published; choose another version."
  elif [[ "$BUMP_REGISTRY_RESULT" != *"E404"* ]] && [[ "$BUMP_REGISTRY_RESULT" != *"is not in this registry"* ]]; then
    fail "Could not verify ${PACKAGE_NAME}@${RELEASE_VERSION} is unpublished:\n${BUMP_REGISTRY_RESULT}"
  fi
  echo -e "${GREEN}  ✓ will bump ${PACKAGE_VERSION} → ${RELEASE_VERSION}${NC}"
else
  [ -z "$TAG_COMMIT" ] || [ "$TAG_EXISTS" = true ] ||
    fail "Git tag $TAG points to $TAG_COMMIT instead of the current commit."
  [ -z "$RELEASE_REQUEST" ] ||
    fail "${PACKAGE_NAME}@${PACKAGE_VERSION} is not released yet; run ./publish.sh without a release type to publish it."
fi

step 3 "Linting and auditing production dependencies..."
npm run lint
npm audit --omit=dev --audit-level=high
echo -e "${GREEN}  ✓ Lint and audit successful${NC}"

step 4 "Building..."
npm run build
echo -e "${GREEN}  ✓ Build successful${NC}"

step 5 "Testing..."
npm test
echo -e "${GREEN}  ✓ Tests successful${NC}"

step 6 "Checking package contents..."
node tools/check-package-contents.mjs
npm pack --dry-run

step 7 "Checking credentials and confirming..."
gh auth status >/dev/null 2>&1 || fail "Authenticate GitHub CLI with: gh auth login"
if [ "$PUBLISHED" = false ]; then
  npm whoami >/dev/null 2>&1 || fail "Authenticate npm with: npm login"
fi
verify_state_unchanged "while release checks were running"
REPOSITORY_URL=$(gh repo view --json url --jq .url)
if gh release view "$TAG" >/dev/null 2>&1; then
  RELEASE_EXISTS=true
fi
[ "$PUBLISHED" = true ] || [ "$RELEASE_EXISTS" = false ] ||
  fail "GitHub Release $TAG exists, but the npm package is not published."
if [ "$PUBLISHED" = true ] && [ "$TAG_EXISTS" = true ] && [ "$RELEASE_EXISTS" = true ]; then
  echo -e "${GREEN}  ✓ ${PACKAGE_NAME}@${PACKAGE_VERSION}, ${TAG}, and its GitHub Release already exist${NC}"
  exit 0
fi
echo ""
echo "  Package:    ${PACKAGE_NAME}@${RELEASE_VERSION}"
if [ "$NEEDS_BUMP" = true ]; then
  echo "  Bump:       ${PACKAGE_VERSION} → ${RELEASE_VERSION} (commit pushed to origin/main)"
fi
echo "  Git tag:    ${TAG}"
echo "  Repository: ${REPOSITORY_URL}"
echo ""
if [ "$PUBLISHED" = true ]; then
  EXPECTED_CONFIRMATION="finalize ${PACKAGE_NAME}@${RELEASE_VERSION}"
else
  EXPECTED_CONFIRMATION="publish ${PACKAGE_NAME}@${RELEASE_VERSION}"
fi
if ! read -r -p "Type '${EXPECTED_CONFIRMATION}' to continue: " CONFIRMATION; then
  fail "Interactive confirmation is required."
fi
[ "$CONFIRMATION" = "$EXPECTED_CONFIRMATION" ] || fail "Publish cancelled."
verify_state_unchanged "while waiting for confirmation"
verify_remote_main_unchanged

step 8 "Publishing and creating the GitHub release..."
if [ "$NEEDS_BUMP" = true ]; then
  npm version "$RELEASE_VERSION" --no-git-tag-version >/dev/null || {
    rollback_bump
    fail "npm version ${RELEASE_VERSION} failed."
  }
  BUMPED_CHECKSUM=$(version_files_checksum)
  BUMPED_FILES=$(git diff --name-only | LC_ALL=C sort | tr '\n' ' ')
  [ "$BUMPED_FILES" = "package-lock.json package.json " ] || {
    rollback_bump
    fail "Version bump touched unexpected files: ${BUMPED_FILES}"
  }
  git commit --quiet -m "chore(release): ${RELEASE_VERSION}" -- package.json package-lock.json || {
    rollback_bump
    fail "Could not commit the version bump."
  }
  BUMP_COMMIT=$(git rev-parse HEAD)
  # Plain (non-force) push: rejected if origin/main moved since the last check.
  git push origin HEAD:main || {
    rollback_bump
    fail "Could not push the version bump to origin/main; nothing was published. If origin/main already has the bump commit, run 'git pull --ff-only' and rerun ./publish.sh."
  }
  CURRENT_COMMIT=$BUMP_COMMIT
  PACKAGE_VERSION=$RELEASE_VERSION
  verify_state_unchanged "while pushing the version bump"
  echo -e "${GREEN}  ✓ Bumped to ${RELEASE_VERSION} and pushed to origin/main${NC}"
fi
if [ "$PUBLISHED" = false ]; then
  if npm publish --access public; then
    PUBLISHED=true
  else
    # npm can report a network error after the registry accepted the package.
    RECOVERED_GIT_HEAD=$(npm view "${PACKAGE_NAME}@${PACKAGE_VERSION}" gitHead 2>/dev/null || true)
    [ "$RECOVERED_GIT_HEAD" = "$CURRENT_COMMIT" ] ||
      fail "npm publish failed and the registry does not contain this commit."
    PUBLISHED=true
    echo -e "${YELLOW}  ! npm publish returned an error, but the registry contains this commit; resuming${NC}"
  fi
fi
if [ "$TAG_EXISTS" = false ]; then
  git tag -a "$TAG" -m "${PACKAGE_NAME} ${PACKAGE_VERSION}"
fi
git push origin "$TAG"
if [ "$RELEASE_EXISTS" = false ]; then
  gh release create "$TAG" --verify-tag --generate-notes --title "$TAG"
fi

echo ""
echo -e "${GREEN}═══════════════════════════════════════════════${NC}"
echo -e "${GREEN}  Published ${PACKAGE_NAME}@${PACKAGE_VERSION}${NC}"
echo -e "${GREEN}  npm: https://www.npmjs.com/package/${PACKAGE_NAME}${NC}"
echo -e "${GREEN}  release: ${REPOSITORY_URL}/releases/tag/${TAG}${NC}"
echo -e "${GREEN}═══════════════════════════════════════════════${NC}"
