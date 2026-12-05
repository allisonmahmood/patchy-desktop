#!/usr/bin/env bash
# Runs the Patchy desktop prototype.
#   scripts/patchy-dev.sh desktop   Electron app, development folders  (pnpm patchy:desktop)
#   scripts/patchy-dev.sh web       browser client, development folders (pnpm patchy:web)
#   scripts/patchy-dev.sh app       Electron app for real use            (pnpm patchy:app)
#
# desktop and web keep everything under ~/.local/share/patchy-desktop-dev and never reach
# production: they use the test connection file when there is one, and sign-in points at
# PATCHY_DESKTOP_INSTANCE only when it is set (unset, sign-in says it isn't available).
#
# app is the real use: its own home (~/.patchy-desktop-app, server state and Electron profile both
# under it), patches' repos in ~/Patchy, no connection file, and Patchy at https://cloud.patchyhq.com
# unless PATCHY_DESKTOP_INSTANCE says otherwise.
# Sign-in also needs the app's client id (PATCHY_DESKTOP_CLIENT_ID, or the one built in once it
# has an address).
#
# Extra arguments go to scripts/dev-runner.ts. PATCHY_DESKTOP_HOME, PATCHY_DESKTOP_CONNECTION (set
# it empty for none), PATCHY_DESKTOP_PROJECTS, PATCHY_DESKTOP_USER_DATA, PATCHY_DESKTOP_INSTANCE and
# PATCHY_DESKTOP_CLIENT_ID override the defaults below.
set -euo pipefail

mode="${1:-desktop}"
shift || true
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dev="$HOME/.local/share/patchy-desktop-dev"

case "$mode" in
  desktop | web)
    export PATCHY_DESKTOP_HOME="${PATCHY_DESKTOP_HOME:-$dev/home}"
    export PATCHY_DESKTOP_CONNECTION="${PATCHY_DESKTOP_CONNECTION-$dev/connection.json}"
    # Patches' repos: never the real ~/Patchy, which holds repos bound to production.
    export PATCHY_DESKTOP_PROJECTS="${PATCHY_DESKTOP_PROJECTS:-$dev/Patchy}"
    # A development run never signs in to production: no instance set means no sign-in.
    export PATCHY_DESKTOP_INSTANCE="${PATCHY_DESKTOP_INSTANCE:-none}"
    ;;
  app)
    # Not ~/.patchy-desktop: the dev runner drops that exact home (it is the installed app's), and
    # the server would then share ~/.patchy-desktop/dev with a plain dev launch.
    export PATCHY_DESKTOP_HOME="${PATCHY_DESKTOP_HOME:-$HOME/.patchy-desktop-app}"
    export PATCHY_DESKTOP_CONNECTION="${PATCHY_DESKTOP_CONNECTION-}"
    ;;
  *)
    echo "usage: $0 desktop|web|app [dev-runner flags]" >&2
    exit 2
    ;;
esac
# Electron's own profile (cookies, local storage) lives with the home, so a fresh home is a first open.
export PATCHY_DESKTOP_USER_DATA="${PATCHY_DESKTOP_USER_DATA:-$PATCHY_DESKTOP_HOME/electron}"
# Never seed from, or bootstrap a project out of, anything outside the app's own home.
export PATCHY_DESKTOP_DEV_SEED=0
export PATCHY_DESKTOP_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=0
export PATH="$repo/node_modules/.bin:$PATH"

runner="dev:desktop"
[ "$mode" = web ] && runner="dev"

if [ -n "$PATCHY_DESKTOP_CONNECTION" ] && [ ! -r "$PATCHY_DESKTOP_CONNECTION" ]; then
  echo "[patchy] no connection file at $PATCHY_DESKTOP_CONNECTION; starting not connected" >&2
fi

mkdir -p "$PATCHY_DESKTOP_HOME"
[ -n "${PATCHY_DESKTOP_PROJECTS:-}" ] && mkdir -p "$PATCHY_DESKTOP_PROJECTS"
cd "$repo"
exec node scripts/dev-runner.ts "$runner" --home-dir "$PATCHY_DESKTOP_HOME" --no-seed "$@"
