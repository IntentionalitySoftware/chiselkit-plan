#!/bin/sh
# Run a command with /usr/share/zoneinfo replaced, inside a bubblewrap mount namespace, by a read-only copy
# that adds the +VERSION file Ubuntu's tzdata package omits. Only for a host whose tzdata package is 2026f;
# verify.py still checks the UTC and America/Chicago bytes against lock.json. Nothing outside .tools/ is written.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
version=$(dpkg-query -W -f '${Version}' tzdata 2>/dev/null || true)
case "$version" in
  2026f-*) ;;
  *) echo "linux-tzdb.sh: tzdata package is '${version:-missing}', not 2026f; refusing to label it 2026f" >&2; exit 2 ;;
esac
command -v bwrap >/dev/null || { echo "linux-tzdb.sh: install bubblewrap (apt install bubblewrap)" >&2; exit 2; }
copy="$root/.tools/zoneinfo-$version"
if [ ! -f "$copy/+VERSION" ]; then
  rm -rf "$copy.tmp"
  mkdir -p "$root/.tools"
  cp -a /usr/share/zoneinfo "$copy.tmp"
  printf '2026f\n' > "$copy.tmp/+VERSION"
  mv "$copy.tmp" "$copy"
fi
exec bwrap --dev-bind / / --ro-bind "$copy" /usr/share/zoneinfo -- "$@"
