#!/usr/bin/env bash
# One-time setup on Arch Linux. Future updates come through the normal system upgrade.
set -euo pipefail
key=0E7AC9F38E37520ED1D9BDDF1389475353F0F42D
server=https://github.com/allisonmahmood/patchy-desktop/releases/latest/download
if [[ $(uname -m) != x86_64 ]] || ! command -v pacman-conf >/dev/null; then
  echo "Patchy's pacman repository requires x86-64 Arch Linux." >&2
  exit 1
fi

repos=$(pacman-conf --repo-list)
if grep -Fxq patchy <<<"$repos"; then
  if [[ $(pacman-conf --repo patchy Server) != "$server" ||
        $(pacman-conf --repo patchy SigLevel) != $'PackageRequired\nPackageTrustedOnly\nDatabaseRequired\nDatabaseTrustedOnly' ]]; then
    echo 'A different [patchy] repository is already configured. Check /etc/pacman.conf.' >&2
    exit 1
  fi
else
  # Verify the key and live database before adding a source used by every system upgrade.
  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  for file in patchy.asc patchy.db patchy.db.sig; do
    curl -q --proto '=https' -fsSL "$server/$file" -o "$tmp/$file"
  done
  gpg --homedir "$tmp" --batch --import "$tmp/patchy.asc"
  gpg --homedir "$tmp" --batch --export "$key" >"$tmp/trusted.gpg"
  gpgv --keyring "$tmp/trusted.gpg" "$tmp/patchy.db.sig" "$tmp/patchy.db"
  sudo pacman-key --add "$tmp/trusted.gpg"
  sudo pacman-key --lsign-key "$key"
  printf '\n[patchy]\nSigLevel = Required TrustedOnly\nServer = %s\n' "$server" |
    sudo tee -a /etc/pacman.conf >/dev/null
fi
sudo pacman -Syu --needed patchy/patchy-desktop
