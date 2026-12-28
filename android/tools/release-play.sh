#!/usr/bin/env bash
# One command for a Google Play release: build on the mini PC, sign on this Mac, check against
# Play, and (only when you say so) upload.
#
#   android/tools/release-play.sh                  # newest v* tag: build, sign, dry run. Uploads nothing.
#   android/tools/release-play.sh upload           # the same, then asks, then uploads
#   android/tools/release-play.sh v0.12.0 upload   # a named tag or commit instead of the newest tag
#   android/tools/release-play.sh upload --track closed   # another track (default: internal)
#
# Run it in a Terminal tab: you type the upload key password during signing, and "upload <code>"
# to confirm the upload. The upload makes a DRAFT release; you start the rollout in Play Console.
#
# The steps (each is its own script, and each can be run alone):
#   1. android/tools/build-play-bundle-minipc.sh   build + unit tests on the mini PC
#   2. android/tools/sign-play-bundle.sh           sign with the upload key, on this Mac
#   3. android/tools/upload-play-bundle.mjs        check against Play; upload with "upload"
# If the signed bundle for this tag already exists, steps 1 and 2 are skipped. Delete it to rebuild.
# First-time setup of the Play key: docs/PLAY_UPLOAD.md.
set -euo pipefail

usage() { sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

tag=""
upload=0
track="internal"
extra=()
while [ $# -gt 0 ]; do
  case "$1" in
    upload) upload=1 ;;
    --track) track="${2:-}"; [ -n "$track" ] || usage; shift ;;
    --replace-draft) extra+=(--replace-draft) ;;
    -h|--help) usage ;;
    -*) echo "Unknown option $1" >&2; usage ;;
    *) [ -z "$tag" ] || usage; tag="$1" ;;
  esac
  shift
done

cd "$(git rev-parse --show-toplevel)"
if [ -z "$tag" ]; then
  tag=$(git tag --list 'v[0-9]*' --sort=-v:refname | head -n 1)
  [ -n "$tag" ] || { echo "There is no v* tag here. Run 'git fetch --tags', or name a tag or commit." >&2; exit 2; }
  echo "No tag given. Using the newest one: $tag"
fi
git rev-parse --verify --quiet "$tag^{commit}" >/dev/null || {
  echo "There is no tag or commit called $tag here. Run 'git fetch --tags' first?" >&2
  exit 2
}
code=$(git rev-list --count "$tag")
sha=$(git rev-parse --short=7 "$tag^{commit}")
unsigned="android/dist-play/tabsend-play-$code-$sha-unsigned.aab"
signed="android/dist-play/tabsend-play-$code-$sha.aab"

if [ -f "$signed" ]; then
  echo "Reusing the signed bundle that is already here: $signed"
else
  android/tools/build-play-bundle-minipc.sh "$tag"
  android/tools/sign-play-bundle.sh "$unsigned"
fi

args=("$signed" --track "$track")
case "$tag" in v[0-9]*) args+=(--notes-version "${tag#v}") ;; esac
if [ "$upload" -eq 0 ]; then args+=(--dry-run); fi

status=0
node android/tools/upload-play-bundle.mjs ${extra[@]+"${extra[@]}"} "${args[@]}" || status=$?

if [ "$upload" -eq 0 ] && [ "$status" -eq 0 ]; then
  echo ""
  echo "To upload it for real: android/tools/release-play.sh $tag upload"
fi
if [ "$status" -eq 2 ]; then
  echo ""
  echo "The bundle is built and signed ($signed), but Play was not checked. See above."
fi
exit "$status"
