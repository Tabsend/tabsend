#!/usr/bin/env bash
# Signs a Play bundle with the Tabsend upload key, on this Mac.
#
#   android/tools/sign-play-bundle.sh <bundle-unsigned.aab> [signed.aab]
#
# Run it in a Terminal tab: the key password is typed by you, at jarsigner's own prompt.
# Nothing in this script reads, stores or passes the password. The key stays on this Mac
# (~/Tabsend signing/tabsend-upload.p12, alias "upload"; made by android/tools/make-upload-key.sh).
#
# The signed copy is named like the input without "-unsigned". It is verified, its
# certificate fingerprint is checked against the upload key's, and the unsigned file is
# deleted. Needs the Mac's JDK 17 (Homebrew: openjdk@17).
set -euo pipefail

in="${1:-}"
if [ -z "$in" ] || [ "$in" = "-h" ] || [ "$in" = "--help" ]; then
  sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi
[ -f "$in" ] || { echo "The file $in does not exist." >&2; exit 2; }

out="${2:-}"
if [ -z "$out" ]; then
  case "$in" in
    *-unsigned.aab) out="${in%-unsigned.aab}.aab" ;;
    *) echo "Name the signed file as the second argument (the input is not called *-unsigned.aab)." >&2; exit 2 ;;
  esac
fi

key="$HOME/Tabsend signing/tabsend-upload.p12"
[ -f "$key" ] || { echo "The upload key is missing: $key (android/tools/make-upload-key.sh made it)." >&2; exit 2; }
export JAVA_HOME="${JAVA_HOME:-/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home}"
[ -x "$JAVA_HOME/bin/jarsigner" ] || { echo "No JDK 17 at $JAVA_HOME. Install it: brew install openjdk@17" >&2; exit 2; }
[ -t 0 ] || { echo "Run this in a Terminal tab: it asks you for the key password." >&2; exit 2; }

cd "$(git rev-parse --show-toplevel)"
expected=$(node -e "import('./android/tools/upload-play-bundle.mjs').then((m) => console.log(m.UPLOAD_KEY_SHA256))")

cp "$in" "$out"
echo "Signing $out. Type the upload key password when asked."
if ! "$JAVA_HOME/bin/jarsigner" -keystore "$key" -storetype PKCS12 -sigalg SHA256withRSA -digestalg SHA-256 "$out" upload; then
  rm -f "$out"
  echo "Signing failed (wrong password?). Nothing was kept." >&2
  exit 1
fi

if ! "$JAVA_HOME/bin/jarsigner" -verify "$out" | grep -q 'jar verified'; then
  rm -f "$out"
  echo "The signed bundle did not verify. Nothing was kept." >&2
  exit 1
fi
actual=$("$JAVA_HOME/bin/keytool" -printcert -jarfile "$out" | awk '/SHA256:/ {print $2; exit}')
echo "Signed with certificate SHA-256: $actual"
if [ "$actual" != "$expected" ]; then
  echo "That is NOT the Tabsend upload key (expected $expected). Play would refuse it. Removed." >&2
  rm -f "$out"
  exit 1
fi

[ "$out" = "$in" ] || rm -f "$in"
echo "Signed and verified: $out"
