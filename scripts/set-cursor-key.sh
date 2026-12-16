#!/bin/bash
# Writes CURSOR_API_KEY to .env (gitignored). Does not print the key.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "Game Night — set Cursor API key"
echo "Get a key at: https://cursor.com/dashboard/integrations"
echo
printf "Paste CURSOR_API_KEY (hidden): "
read -rs KEY
echo
if [ -z "$KEY" ]; then
  echo "No key entered. Aborted."
  exit 1
fi

# Preserve other .env lines if present
if [ -f .env ]; then
  grep -v '^CURSOR_API_KEY=' .env > .env.tmp || true
  mv .env.tmp .env
fi
printf 'CURSOR_API_KEY=%s\n' "$KEY" >> .env
chmod 600 .env
echo
echo "Saved to $(pwd)/.env (gitignored)."
echo "Back in Cursor chat, say: try now"
echo
exec bash -l
