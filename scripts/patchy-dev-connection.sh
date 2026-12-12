#!/usr/bin/env bash
# Makes the Patchy connection file Patchy Desktop reads, for one person of a patchy-cloud
# checkout's local dev environment. Run `pnpm dev up brightline` in that checkout first.
#
#   scripts/patchy-dev-connection.sh <patchy-cloud checkout> [person] [output file]
#
# person: a key, first name or email of someone in the environment (default jordan).
# output: default <dev root>/connection.json, where scripts/patchy-dev.sh
#         looks; the person's signed-in CLI state goes beside it, in cli-state-<person>/.
#
# It mints an agent connection for Patchy MCP (`pnpm dev mcp-token`), signs the environment's CLI in
# as the person through the device login a browser would confirm, and writes the file (mode 600).
# Only local instances: it refuses any address that is not on a .localhost host. Needs jq and curl.
set -euo pipefail

die() {
  echo "patchy-dev-connection: $*" >&2
  exit 1
}

[ $# -ge 1 ] && [ $# -le 3 ] || die "usage: $0 <patchy-cloud checkout> [person, default jordan] [output file]"
command -v jq > /dev/null || die "needs jq"
command -v curl > /dev/null || die "needs curl"
command -v pnpm > /dev/null || die "needs pnpm"

checkout="$(cd "$1" 2> /dev/null && pwd)" || die "no folder at $1"
person="${2:-jordan}"
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dev_root="$(node "$repo/scripts/patchy-dev-root.mjs")"
out="${3:-$dev_root/connection.json}"
[ "$(jq -r .name "$checkout/package.json" 2> /dev/null)" = patchy-cloud ] ||
  die "$checkout is not a patchy-cloud checkout"

# The checkout's dev tooling wants the Node its mise.toml pins. Say so up front when the first node
# on PATH is another one; this script does not change PATH for you.
pinned="$(sed -n 's/^node *= *"\([0-9]*\).*/\1/p' "$checkout/mise.toml" 2> /dev/null | head -n1)"
node_hint=""
if [ -n "$pinned" ]; then
  current="$(node --version 2> /dev/null | sed 's/^v\([0-9]*\).*/\1/')"
  if [ "$current" != "$pinned" ]; then
    found="$(command -v node || echo none) ($(node --version 2> /dev/null || echo missing))"
    node_hint="The checkout pins Node $pinned (mise.toml), but the first node on PATH is $found. Put Node $pinned first on PATH and run this again."
    echo "patchy-dev-connection: note: the checkout pins Node $pinned, the first node on PATH is $found; if a step fails, check that first" >&2
  fi
fi

# Runs a `pnpm dev` command in the checkout and prints its stdout; on failure shows the end of its
# stderr and the Node hint.
dev() {
  local output errors status=0
  errors="$(mktemp)"
  output="$(cd "$checkout" && pnpm --silent dev "$@" 2> "$errors")" || status=$?
  if [ "$status" -ne 0 ]; then
    tail -n 15 "$errors" >&2
    rm -f "$errors"
    die "\`pnpm dev $*\` failed in $checkout (exit $status).${node_hint:+ If that looks like a Node problem: $node_hint}"
  fi
  rm -f "$errors"
  printf '%s' "$output"
}

on_localhost() {
  local host
  host="$(sed -E 's#^https?://([^/:]+).*#\1#' <<< "$1")"
  [[ "$host" == *.localhost ]]
}

# The running instance: its address (the environment's own host) and the environment's folder.
plan="$(dev --dry-run --json)"
instance="$(jq -r '.apiUrl // empty' <<< "$plan" 2> /dev/null)" || die "could not read the plan: $plan"
[ -n "$instance" ] || die "the plan names no instance address"
on_localhost "$instance" || die "refusing $instance: not a .localhost address. Run \`pnpm dev up brightline\` in $checkout."
[ "$(jq -r '.environment.scenario // empty' <<< "$plan")" != "" ] ||
  die "no environment is up. Run \`pnpm dev up brightline\` in $checkout first."
curl -fsS -m 5 "$instance/healthz" > /dev/null || die "$instance/healthz does not answer. Is the instance up? (\`pnpm dev status\` in $checkout)"
label="$(sed -E 's#^https?://([^/:]+)\.localhost.*#\1#' <<< "$instance")"
envdir="${XDG_DATA_HOME:-$HOME/.local/share}/patchy-dev/$label"
[ "$(jq -r .apiUrl "$envdir/environment.json" 2> /dev/null)" = "$instance" ] ||
  die "no environment for $instance at $envdir"
bindir="$envdir/bin"
[ -x "$bindir/patchy" ] || die "no CLI at $bindir/patchy"

# An agent connection for the person: Patchy MCP's bearer token, and who it acts for.
minted="$(dev mcp-token "$person" --client Patchy --json)"
token="$(jq -r '.token // empty' <<< "$minted")"
email="$(jq -r '.person.email // empty' <<< "$minted")"
name="$(jq -r '.person.name // empty' <<< "$minted")"
company="$(jq -r '.person.company // empty' <<< "$minted")"
[ -n "$token" ] && [ -n "$email" ] || die "\`pnpm dev mcp-token $person\` returned no token or person"

# The CLI, signed in as the person in its own state folder. The folder is this script's (marked), so
# a re-run starts it fresh; anything else at that path is left alone.
mkdir -p "$(dirname "$out")"
out="$(cd "$(dirname "$out")" && pwd)/$(basename "$out")"
state="$(dirname "$out")/cli-state-$(sed 's/[^A-Za-z0-9._-]/_/g' <<< "$person")"
marker="$state/.patchy-dev-connection"
if [ -e "$state" ]; then
  [ -f "$marker" ] || die "$state exists and was not made by this script; move it away first"
  rm -rf "$state"
fi
mkdir -p "$state"
: > "$marker"
patchy_cli() {
  env -u PATCHY_API_TOKEN PATCHY_API_URL="$instance" PATCHY_STATE_DIR="$state" \
    PATH="$bindir:$PATH" patchy "$@"
}

jar="$(mktemp)"
trap 'rm -f "$jar"' EXIT
login="$(patchy_cli login --json)" || die "patchy login failed: $login"
verify="$(jq -r '.verificationUrl // empty' <<< "$login")"
code="$(jq -r '.userCode // empty' <<< "$login")"
[ -n "$verify" ] && [ -n "$code" ] || die "patchy login printed no verificationUrl or userCode"
on_localhost "$verify" || die "refusing to confirm at $verify: not a .localhost address"
encoded="$(jq -rn --arg v "$email" '$v | @uri')"
sign_in="$instance/dev/sign-in?as=$encoded&return=/"
# Sign the browser side in as the person, read the account the confirm page was rendered for, confirm.
curl -fsS -c "$jar" -b "$jar" -o /dev/null "$sign_in" || die "dev sign-in as $email failed"
page="$(curl -fsS -c "$jar" -b "$jar" "$verify")" || die "could not open the device login page"
user_id="$(grep -o 'name="userId" value="[^"]*"' <<< "$page" | head -n1 | sed 's/.*value="\([^"]*\)"/\1/')"
[ -n "$user_id" ] || die "the device login page has no userId field (not signed in as $email?)"
curl -fsS -c "$jar" -b "$jar" -o /dev/null -X POST "$instance/login/device" \
  -H "Origin: $instance" \
  --data-urlencode "code=$code" \
  --data-urlencode "userId=$user_id" \
  --data-urlencode "machineName=Patchy desktop" \
  --data-urlencode "action=confirm" || die "confirming the device login failed"
patchy_cli login --complete "$code" --wait 10 --json > /dev/null || die "patchy login --complete failed"
signed_in="$(patchy_cli whoami --json 2> /dev/null | jq -r '.user.email // empty')"
[ "$signed_in" = "$email" ] || die "the CLI is signed in as '${signed_in:-nobody}', not $email"

# The connection file; the token goes to jq through its environment, never on a command line.
tmp="$(mktemp "$out.XXXXXX")"
chmod 600 "$tmp"
TOKEN="$token" jq -n \
  --arg instance "$instance" --arg email "$email" --arg name "$name" --arg company "$company" \
  --arg bindir "$bindir" --arg state "$state" --arg signin "$sign_in" \
  '{
    instanceUrl: $instance,
    homeUrl: ($instance + "/"),
    person: { email: $email, name: $name, company: $company },
    mcp: { url: ($instance + "/mcp"), token: $ENV.TOKEN },
    cli: { binDir: $bindir, stateDir: $state },
    devSignInUrl: $signin
  }' > "$tmp"
mv "$tmp" "$out"

echo "Connection for $name <$email> at $company on $instance"
echo "  file  $out"
echo "  CLI   $bindir/patchy, signed in at $state"
echo "Start the app with it: PATCHY_DESKTOP_CONNECTION=$out pnpm patchy:desktop"
