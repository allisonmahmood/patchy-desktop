import {
  CLI_RELEASE_DEFAULT_BASE_URL,
  CLI_RELEASE_REPOSITORY,
} from "@patchy-desktop/shared/cliRelease";

// Public builds need just curl or wget. For private releases let the host's own gh handle
// authentication. No credentials in runner files or arguments, and no fallback for mirrors.
export const patchyHostDownload = `
  pd_public_fetch() {
    if command -v curl >/dev/null 2>&1; then
      curl -fsL --connect-timeout 30 --max-time "$3" "$1" -o "$2"
    elif command -v wget >/dev/null 2>&1; then
      wget -q --timeout=30 --tries=1 "$1" -O "$2"
    else
      return 1
    fi
  }
  pd_fetch() {
    if [ -z "\${PD_USE_GH:-}" ] && pd_public_fetch "$@"; then return 0; fi
    if [ "$PATCHY_DESKTOP_RELEASE_BASE_URL" = "${CLI_RELEASE_DEFAULT_BASE_URL}" ]; then
      PD_USE_GH=1
      # A non-interactive SSH session may omit Homebrew and the user's bin directory.
      if (
        PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin"
        command -v gh >/dev/null 2>&1 || exit 1
        export GH_PROMPT_DISABLED=1
        PD_TIMEOUT=$3
        set -- gh release download "v$PATCHY_DESKTOP_ARCHIVE_VERSION" \\
          --repo "github.com/${CLI_RELEASE_REPOSITORY}" --pattern "\${2##*/}" --output "$2" --clobber
        if command -v timeout >/dev/null 2>&1; then set -- timeout "$PD_TIMEOUT" "$@"; fi
        "$@"
      ); then
        return 0
      fi
      printf 'For private releases, sign in with gh on this computer using an account with access to ${CLI_RELEASE_REPOSITORY}. If SSH cannot access the Mac keychain, install the matching host from Terminal on the Mac first.\\n' >&2
    fi
    printf 'Could not download patchy-desktop %s from %s. Check the release and install curl or wget on this computer.\\n' "$PATCHY_DESKTOP_ARCHIVE_VERSION" "$PATCHY_DESKTOP_RELEASE_BASE_URL_SHOWN" >&2
    exit 1
  }
`;
