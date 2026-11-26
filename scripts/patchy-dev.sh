#!/usr/bin/env bash
# Runs the Patchy desktop prototype with its own home and the Patchy connection file.
#   scripts/patchy-dev.sh desktop   Electron app        (pnpm patchy:desktop)
#   scripts/patchy-dev.sh web       browser client      (pnpm patchy:web)
# Extra arguments go to scripts/dev-runner.ts. PATCHY_DESKTOP_HOME, PATCHY_DESKTOP_CONNECTION,
# PATCHY_DESKTOP_PROJECTS and PATCHY_DESKTOP_USER_DATA override the defaults below.
set -euo pipefail

mode="${1:-desktop}"
shift || true
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

export PATCHY_DESKTOP_HOME="${PATCHY_DESKTOP_HOME:-$HOME/.local/share/patchy-desktop-dev/home}"
export PATCHY_DESKTOP_CONNECTION="${PATCHY_DESKTOP_CONNECTION:-$HOME/.local/share/patchy-desktop-dev/connection.json}"
# Patches' repos: never the real ~/Patchy, which holds repos bound to production.
export PATCHY_DESKTOP_PROJECTS="${PATCHY_DESKTOP_PROJECTS:-$HOME/.local/share/patchy-desktop-dev/Patchy}"
# Electron's own profile (cookies, local storage) lives with the home, so a fresh home is a first open.
export PATCHY_DESKTOP_USER_DATA="${PATCHY_DESKTOP_USER_DATA:-$PATCHY_DESKTOP_HOME/electron}"
# Never seed from, or bootstrap a project out of, anything outside the prototype's own home.
export PATCHY_DESKTOP_DEV_SEED=0
export PATCHY_DESKTOP_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=0
export PATH="$repo/node_modules/.bin:$PATH"

case "$mode" in
  desktop) runner="dev:desktop" ;;
  web) runner="dev" ;;
  *)
    echo "usage: $0 desktop|web [dev-runner flags]" >&2
    exit 2
    ;;
esac

if [ ! -r "$PATCHY_DESKTOP_CONNECTION" ]; then
  echo "[patchy] no connection file at $PATCHY_DESKTOP_CONNECTION; starting not connected" >&2
fi

mkdir -p "$PATCHY_DESKTOP_HOME" "$PATCHY_DESKTOP_PROJECTS"
cd "$repo"
exec node scripts/dev-runner.ts "$runner" --home-dir "$PATCHY_DESKTOP_HOME" --no-seed "$@"
