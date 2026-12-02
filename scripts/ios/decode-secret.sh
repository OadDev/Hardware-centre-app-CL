#!/usr/bin/env bash
# Writes a base64-encoded GitHub secret to a file, accepting the formats people
# usually paste: a single base64 line, base64 wrapped over several lines, the
# full output of Windows `certutil -encode` (with its -----BEGIN/END----- lines),
# or, for a .p8 key, the key file's own text.
#
#   decode-secret.sh <ENV_VAR_NAME> <output file>
set -euo pipefail

name="$1"
out="$2"
value="${!name:-}"

if [ -z "$value" ]; then
  echo "::error::The $name secret is empty or missing."
  exit 1
fi

if printf '%s' "$value" | grep -q 'BEGIN PRIVATE KEY'; then
  printf '%s\n' "$value" > "$out"
else
  printf '%s\n' "$value" | sed '/^-----/d' | tr -d ' \r\n\t' | base64 --decode > "$out"
fi

if [ ! -s "$out" ]; then
  echo "::error::Could not decode the $name secret."
  exit 1
fi
