# Install Patchy on Arch Linux or Omarchy

On an x86-64 computer, quit Patchy and run this once. If you already use the AppImage, your conversations, assistants and settings will carry over.

```bash
curl -fLSs https://github.com/allisonmahmood/patchy-desktop/releases/latest/download/patchy-arch.sh -o patchy-arch.sh &&
  bash patchy-arch.sh
```

The [setup script](../../scripts/patchy/arch/install.sh) checks the repository signature, asks for sudo to trust Patchy's package key and adds `[patchy]` to `/etc/pacman.conf`. It runs a full system upgrade with the install. Review the transaction before confirming. The key is trusted by pacman system-wide.

The signing key fingerprint is `A7C39C4C8F06F283FDB499FF1362D8194DCEF976`.

Open **Patchy** from the app menu or run `patchy-desktop-gui`. The separate `patchy-desktop` command is for the host CLI. Unlock your desktop keyring to save [connections to other computers](patchy-host.md).

## Updates

Quit Patchy before your normal system upgrade (`sudo pacman -Syu`) and reopen it afterward. The in-app update link opens the release notes. You can ignore the AppImage.

## Removal

Run `sudo pacman -R patchy-desktop` to remove the app. Your personal data stays in place. To disconnect the repository too, remove the `[patchy]` section and its two lines from `/etc/pacman.conf`, then run `sudo pacman-key --delete A7C39C4C8F06F283FDB499FF1362D8194DCEF976`.
