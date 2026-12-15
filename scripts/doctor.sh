#!/usr/bin/env bash
# Works before installation, from the caller's project.
set -eu
kit="$(cd "$(dirname "$0")/.." && pwd)"
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo "Node 20+ required. Select Node 24, then run this check again."
  exit 1
fi
if [[ ! -f "$kit/dist/cli.js" ]] || ! node "$kit/dist/cli.js" --help 2>/dev/null | grep -q 'research-orchestrator doctor'; then
  echo "Kit build missing, outdated or unable to load dependencies."
  printf 'Next: (cd %q && npm ci && npm run build) && bash %q\n' "$kit" "$kit/scripts/doctor.sh"
  exit 1
fi
exec node "$kit/dist/cli.js" doctor
