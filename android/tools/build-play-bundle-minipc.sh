#!/usr/bin/env bash
# Builds the UNSIGNED Google Play bundle on the mini PC (the Mac has no Android SDK, by design).
#
#   android/tools/build-play-bundle-minipc.sh <tag>
#
# Writes android/dist-play/tabsend-play-<versionCode>-<sha>-unsigned.aab. Sign it next with
# android/tools/sign-play-bundle.sh, or run android/tools/release-play.sh to do every step.
#
# What it does: copies the tag's android/ and shared/ folders to ~/src/Tabsend on the mini PC,
# gives the build the five Firebase/wake values (read from the repository variables with `gh`)
# plus the versionCode, runs the unit tests of both store builds, the F-Droid library check and
# `bundlePlayRelease` (about 4 minutes), copies the
# bundle back, then deletes the temporary env file there and stops Gradle. No signing key is
# ever on the mini PC. The versionCode is the commit count of the tag, like the iPhone build.
#
# Needs: `ssh minipc` working (home network), `gh` signed in. Run it from a checkout of Tabsend.
set -euo pipefail

ref="${1:-}"
if [ -z "$ref" ] || [ "$ref" = "-h" ] || [ "$ref" = "--help" ]; then
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi

cd "$(git rev-parse --show-toplevel)"
git rev-parse --verify --quiet "$ref^{commit}" >/dev/null || {
  echo "There is no tag or commit called $ref here. Run 'git fetch --tags' first?" >&2
  exit 2
}
code=$(git rev-list --count "$ref")
sha=$(git rev-parse --short=7 "$ref^{commit}")
dest="android/dist-play/tabsend-play-$code-$sha-unsigned.aab"
remote='~/src/Tabsend'

echo "Building $ref: versionCode $code, commit $sha"

if ! ssh -o ConnectTimeout=8 -o BatchMode=yes minipc true 2>/dev/null; then
  echo "Cannot reach the mini PC (ssh minipc). It works at home only. If the address changed, update ~/.ssh/config." >&2
  exit 2
fi
# One build at a time. The brackets stop pgrep from matching its own command line.
if ssh minipc "pgrep -f '[G]radleWrapperMain|[G]radleDaemon' >/dev/null"; then
  echo "A Gradle build is already running on the mini PC. Wait for it, then run this again." >&2
  exit 2
fi

# Read the build values first, so a missing one stops us before anything is copied.
env_lines=""
for k in TABSEND_FCM_APP_ID TABSEND_FCM_PROJECT_ID TABSEND_FCM_API_KEY TABSEND_FCM_SENDER_ID TABSEND_WAKE_FORWARDER_URL; do
  v=$(gh variable get "$k") || { echo "Cannot read the repository variable $k (is gh signed in?)." >&2; exit 2; }
  [ -n "$v" ] || { echo "The repository variable $k is empty." >&2; exit 2; }
  env_lines+=$(printf 'export %s=%q\n' "$k" "$v")$'\n'
done
env_lines+=$(printf 'export TABSEND_PLAY_VERSION_CODE=%q\n' "$code")$'\n'
env_lines+=$(printf 'export TABSEND_PLAY_SHA=%q\n' "$sha")$'\n'

cleanup() {
  ssh -o ConnectTimeout=8 minipc "cd $remote/android 2>/dev/null && { ./gradlew --stop >/dev/null 2>&1 || true; }; rm -f $remote/android/build-env.sh" >/dev/null 2>&1 || true
}
trap cleanup EXIT

ssh minipc "rm -rf $remote && mkdir -p $remote"
git archive "$ref" android shared | ssh minipc "tar -x -C $remote"
printf '%s' "$env_lines" | ssh minipc "umask 077; cat > $remote/android/build-env.sh"

echo "Running the unit tests and the release bundle on the mini PC (about 3 minutes)..."
ssh minipc "cd $remote/android && . ./build-env.sh && chmod +x gradlew && ~/.local/bin/android-gradle -Pkotlin.compiler.execution.strategy=in-process --quiet :app:testPlayDebugUnitTest :app:testFdroidDebugUnitTest :app:checkFdroidClasspath :app:bundlePlayRelease"

mkdir -p android/dist-play
scp -q "minipc:src/Tabsend/android/app/build/outputs/bundle/playRelease/app-play-release.aab" "$dest"
[ "$(wc -c <"$dest")" -gt 1000000 ] || { echo "The bundle that came back is too small. Something went wrong." >&2; rm -f "$dest"; exit 1; }

echo "Built (not signed yet): $dest"
