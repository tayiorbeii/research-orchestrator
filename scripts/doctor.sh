#!/usr/bin/env bash
# Works before installation, from the caller's project.
set -eu
if ! command -v node >/dev/null; then
  echo "Node 24+ required (found missing). Select Node 24, then run this check again."
  exit 1
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'; then
  echo "Node 24+ required (found $(node --version)). Select Node 24, then run this check again."
  exit 1
fi
if ! node -e 'import("node:sqlite").then(() => process.exit(0)).catch(() => process.exit(1))' 2>/dev/null; then
  echo "SQLite: node:sqlite unavailable ($(node --version)). Select a Node 24+ build with SQLite enabled."
  exit 1
fi
kit="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ! -f "$kit/dist/cli.js" ]] || ! node "$kit/dist/cli.js" --help 2>/dev/null | grep -q 'research-orchestrator doctor'; then
  echo "Kit build missing, outdated or unable to load dependencies."
  printf 'Next: (cd %q && npm ci && npm run build) && bash %q\n' "$kit" "$kit/scripts/doctor.sh"
  exit 1
fi
exec node "$kit/dist/cli.js" doctor
