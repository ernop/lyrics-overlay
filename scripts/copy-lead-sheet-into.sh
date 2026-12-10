#!/usr/bin/env bash
# Copies the canonical lead-sheet module into another checkout (voice-wei)
# unchanged, with its checksum, so that checkout loads nothing from this one.
# Run from the receiving repository: <this repo>/scripts/copy-lead-sheet-into.sh .
set -euo pipefail

if [ "$#" -ne 1 ] || [ ! -d "$1" ]; then
    echo "usage: $0 <target-repository-directory>" >&2
    exit 2
fi
source_file="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/shared/lead-sheet.js"
cp "$source_file" "$1/lead-sheet.js"
(cd "$1" && sha256sum lead-sheet.js > lead-sheet.sha256)
echo "copied lead-sheet.js and lead-sheet.sha256 into $1"
