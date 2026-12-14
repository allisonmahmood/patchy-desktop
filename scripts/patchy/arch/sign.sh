#!/usr/bin/env bash
# Run in the directory containing the release assets. The private key arrives on stdin.
set -euo pipefail
version=$1
fingerprint=$2
[[ $fingerprint =~ ^[A-F0-9]{40}$ ]]
umask 077
export GNUPGHOME
GNUPGHOME=$(mktemp -d)
trap 'gpgconf --kill gpg-agent; rm -rf "$GNUPGHOME"' EXIT
gpg --batch --import
gpg --batch --armor --export "$fingerprint" >patchy.asc
for asset in "patchy-desktop-$version-1-x86_64.pkg.tar.zst" patchy.db patchy.files; do
  gpg --batch --local-user "$fingerprint" --detach-sign "$asset"
  gpg --batch --verify "$asset.sig" "$asset"
done
