#!/usr/bin/env bash
set -euo pipefail

kit_home="${RESEARCH_ORCHESTRATOR_HOME:-}"
if [[ -z "$kit_home" ]]; then
  skill_dir="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
  if [[ -f "$skill_dir/kit-home" && -r "$skill_dir/kit-home" ]]; then
    IFS= read -r kit_home < "$skill_dir/kit-home" || kit_home=""
  fi
fi
if [[ -z "$kit_home" ]]; then
  echo "error: kit location is missing. Set RESEARCH_ORCHESTRATOR_HOME or install the skill with scripts/install-skill.sh." >&2
  exit 1
fi
if [[ ! -f "$kit_home/dist/cli.js" ]]; then
  printf 'error: kit build not found. Check RESEARCH_ORCHESTRATOR_HOME or reinstall the skill, and build the kit with npm run build in %q.\n' "$kit_home" >&2
  exit 1
fi

# Keep flag-only invocations as an offline find shortcut.
case "${1:-}" in
  --goal|--slug|--mode|--out)
    slug=""
    out=""
    mode="mock"
    flags=()
    while (( $# )); do
      case "$1" in
        --slug|--out|--mode|--goal)
          if [[ -z "${2:-}" || "$2" == --* ]]; then
            printf 'error: %s requires a value.\n' "$1" >&2
            exit 1
          fi
          case "$1" in
            --slug) slug="$2"; flags+=("$1" "$2") ;;
            --out) out="$2" ;;
            --mode) mode="$2" ;;
            --goal) flags+=("$1" "$2") ;;
          esac
          shift 2 ;;
        *) flags+=("$1"); shift ;;
      esac
    done
    if [[ -z "$out" ]]; then
      if [[ ! "$slug" =~ ^[a-zA-Z0-9_-]+$ ]]; then
        echo "error: pass --out or a --slug containing only letters, digits, hyphens, and underscores." >&2
        exit 1
      fi
      out="docs/research/$slug"
    fi
    set -- find --out "$out" --mode "$mode" "${flags[@]}"
    ;;
esac

exec node "$kit_home/dist/cli.js" "$@"
