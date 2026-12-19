#!/usr/bin/env bash
set -euo pipefail

force=false
case "${1:-}" in
  --force) force=true; shift ;;
  -h|--help)
    echo "Usage: bash scripts/install-skill.sh [--force]"
    exit 0 ;;
esac
if (( $# )); then
  echo "Usage: bash scripts/install-skill.sh [--force]" >&2
  exit 1
fi

kit_home="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
skills_dir="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}"
mkdir -p -- "$skills_dir"
target="$skills_dir/research-orchestrator"
staging="$target.installing"

if ! (umask 077 && mkdir -- "$staging"); then
  printf 'error: could not create the installation staging directory %s.\n' "$staging" >&2
  exit 1
fi
trap 'rm -rf -- "$staging"' EXIT

if [[ -L "$target" ]]; then
  if ! "$force"; then
    printf 'error: refusing to replace symlink %s. Rerun with --force to replace the link itself.\n' "$target" >&2
    exit 1
  fi
elif [[ -e "$target" && ! -d "$target" ]]; then
  printf 'error: %s exists and is not a directory.\n' "$target" >&2
  exit 1
fi

prepared="$staging/research-orchestrator"
mkdir -- "$prepared"
cp -R -- "$kit_home/skill/research-orchestrator/." "$prepared/"
printf '%s\n' "$kit_home" > "$prepared/kit-home"

previous=""
if [[ -L "$target" ]]; then
  previous="$staging/old-link"
elif [[ -d "$target" ]]; then
  backup="$target.bak-$(date -u +%Y%m%dT%H%M%SZ)"
  previous="$backup"
  suffix=1
  while [[ -e "$previous" || -L "$previous" ]]; do
    previous="$backup-$suffix"
    suffix=$((suffix + 1))
  done
fi
if [[ -n "$previous" ]]; then
  mv -- "$target" "$previous"
fi
if ! mv -- "$prepared" "$target"; then
  if [[ -n "$previous" ]]; then
    if ! mv -- "$previous" "$target"; then
      printf 'error: could not restore the previous installation from %s.\n' "$previous" >&2
      # Preserve the old link if it could not be restored.
      trap - EXIT
    fi
  fi
  exit 1
fi

if [[ -n "$previous" && "$previous" != "$staging/old-link" ]]; then
  printf 'Backed up previous skill to %s\n' "$previous"
fi
printf 'Installed research-orchestrator skill at %s\n' "$target"
