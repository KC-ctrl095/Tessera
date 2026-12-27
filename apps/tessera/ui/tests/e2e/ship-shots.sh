#!/bin/sh
# One checkout, after npm ci in apps/tessera/ui:
#   sh apps/tessera/ui/tests/e2e/ship-shots.sh /path/to/new-output-directory
# Writes shots/<scene>-<device>-<theme>.png (…-before-na for a missing baseline
# feature), layout.jsonl and run.sh logs. Carry both ship-shots files into the
# baseline checkout and use another output directory there. No real account needed.
set -eu
[ "$#" = 1 ] || { echo "usage: $0 OUT_DIR" >&2; exit 2; }
mkdir -p "$1"
E2E_OUT=$(cd "$1" && pwd); export E2E_OUT
[ ! -e "$E2E_OUT/shots" ] || { echo 'Choose a fresh output directory' >&2; exit 2; }
exec sh "$(dirname "$0")/run.sh" ship-shots
