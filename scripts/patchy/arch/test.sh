#!/usr/bin/env bash
# Integration test for the disposable Arch build container. Keep its temporary signatures
# out of the unsigned artifacts passed to the publish job.
set -euo pipefail
version=$1
dir=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
export GNUPGHOME="$work/gpg"
trap 'rm -rf "$work"' EXIT
mkdir -m700 "$GNUPGHOME"
cd "$work"
gpg --batch --passphrase '' --quick-generate-key 'Patchy packaging test' ed25519 sign 0
key=$(gpg --batch --with-colons --list-keys | awk -F: '$1=="fpr" {print $10}')
pkg="patchy-desktop-$version-1-x86_64.pkg.tar.zst"
cp "/release/$pkg" /release/patchy.db /release/patchy.files .
# A small, older package makes pacman exercise an actual system upgrade.
mkdir old
printf 'pkgname = patchy-desktop\npkgver = 0.0.1-1\narch = x86_64\n' > old/.PKGINFO
touch old/old-launcher
bsdtar -cf previous.pkg.tar -C old .PKGINFO old-launcher
gpg --batch --detach-sign previous.pkg.tar
gpg --batch --armor --export-secret-keys "$key" | bash "$dir/sign.sh" "$version" "$key"
gpgconf --kill gpg-agent
unset GNUPGHOME
mkdir -p root/var/lib/pacman cache
cat >pacman.conf <<EOF
[options]
Architecture = auto
RootDir = $work/root
GPGDir = $work/keyring
CacheDir = $work/cache
LogFile = $work/pacman.log
SigLevel = Required TrustedOnly
[patchy]
Server = file://$work
EOF
pm() {
  pacman --config "$work/pacman.conf" --noconfirm "$@"
}
pacman-key --gpgdir "$work/keyring" --init
pacman-key --gpgdir "$work/keyring" --add patchy.asc
pacman-key --gpgdir "$work/keyring" --lsign-key "$key"
pm -Sy
pm -Fy
pm -Fl patchy-desktop | grep 'usr/share/applications/patchy-desktop.desktop$'

# No mirrors in the build container. Skip runtime dependencies, but require signatures.
mv "$pkg.sig" original.sig
if pm -Sdd patchy-desktop >missing-package.log 2>&1; then
  echo 'Installed a package with no signature' >&2
  exit 1
fi
grep -F "$pkg.sig" missing-package.log
mv original.sig "$pkg.sig"
pm -U previous.pkg.tar
test -e root/old-launcher
pm -Syu --nodeps --nodeps
test ! -e root/old-launcher
[[ $(pm -Q patchy-desktop) == "patchy-desktop $version-1" ]]
[[ $(readlink root/usr/bin/patchy-desktop-gui) == /opt/patchy-desktop/patchy-desktop ]]
cmp /patchy.png root/usr/share/icons/hicolor/512x512/apps/patchy-desktop.png
test -x root/opt/patchy-desktop/patchy-desktop
test -f root/opt/patchy-desktop/resources/app.asar
test -f root/opt/patchy-desktop/resources/third-party-licenses/upstream-MIT-LICENSE.txt
test -z "$(find root/opt/patchy-desktop -perm /6022 -print -quit)"
pm -R patchy-desktop
test ! -e root/opt/patchy-desktop
mv patchy.db.sig original.db.sig
if pm -Syy >missing-database.log 2>&1; then
  echo 'Accepted an unsigned repository' >&2
  exit 1
fi
grep -F 'patchy.db.sig' missing-database.log
