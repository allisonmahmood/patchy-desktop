# Install Patchy on Arch Linux or Omarchy

On an x86-64 computer, quit Patchy and run this once. If you already use the AppImage, your conversations, assistants and settings will carry over.

```bash
curl -q --proto '=https' -fLSs https://github.com/allisonmahmood/patchy-desktop/releases/latest/download/patchy-arch.sh -o patchy-arch.sh &&
  echo 'dd833e50da8353b30efb090db7a06bc29efbecc5ae09ecbbe950551c8449ca0d  patchy-arch.sh' | sha256sum -c - &&
  bash patchy-arch.sh
```

The [setup script](../../scripts/patchy/arch/install.sh) checks the repository signature, asks for sudo to trust Patchy's package key and adds `[patchy]` to `/etc/pacman.conf`. It runs a full system upgrade with the install. Review the transaction before confirming. The key is trusted by pacman system-wide.

The signing key fingerprint is `0E7AC9F38E37520ED1D9BDDF1389475353F0F42D`.

Open **Patchy** from the app menu or run `patchy-desktop-gui`. The separate `patchy-desktop` command is for the host CLI. Unlock your desktop keyring to save [connections to other computers](patchy-host.md).

## Updates

Quit Patchy before your normal system upgrade (`sudo pacman -Syu`) and reopen it afterward. The in-app update link opens the release notes. If you previously used the AppImage, remove your old copy and its launcher once the packaged app works.

If you run `omarchy-refresh-pacman`, it replaces your pacman configuration. Repeat the setup above to restore Patchy updates.

## Troubleshooting

- If a package download returns 404 during a release, run `sudo pacman -Syu` again to refresh the package list.
- If the Patchy repository is unavailable, pacman can stop the entire system upgrade. To continue, remove only the `[patchy]` section and its two lines from `/etc/pacman.conf` and retry. Repeat setup once the repository is back. Keep signature checks enabled.
- Patchy uses the standard Arch kernel's unprivileged user namespaces for its sandbox. If your kernel disables them, the app may fail to start.

## Removal

Run `sudo pacman -R patchy-desktop` to remove the app. Your personal data stays in place. To disconnect the repository too, remove the `[patchy]` section and its two lines from `/etc/pacman.conf`, then run `sudo pacman-key --delete 0E7AC9F38E37520ED1D9BDDF1389475353F0F42D`.
