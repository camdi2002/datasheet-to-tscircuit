#!/bin/sh
set -eu

archive=${1:-jobs.zip}

if [ ! -f "$archive" ]; then
  echo "error: runtime archive not found: $archive" >&2
  exit 1
fi

mkdir -p .runtime
cp "$archive" .runtime/jobs.zip

echo "Prepared .runtime/jobs.zip from $archive"
