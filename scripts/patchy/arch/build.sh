#!/usr/bin/env bash
# Run in the pinned Arch container. No network or signing key is needed to package the app.
set -euo pipefail
version=$1
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
dir=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
cp "$dir/PKGBUILD" .
install -m755 /release/Patchy-x86_64.AppImage .
chown nobody .
runuser -u nobody -- env PACKAGER="Patchy Desktop" HOME="$work" PATCHY_RELEASE_VERSION="$version" \
  PATCHY_APPIMAGE_SHA256="$(sha256sum Patchy-x86_64.AppImage | cut -d' ' -f1)" \
  makepkg --nodeps --noconfirm
pkg="patchy-desktop-$version-1-x86_64.pkg.tar.zst"
repo-add patchy.db.tar.gz "$pkg"
# GitHub serves regular files, not repo-add's local symlinks.
install -m644 "$pkg" patchy.db patchy.files /release/
