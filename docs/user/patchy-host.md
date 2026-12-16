# Run agents on another computer

Keep the computer doing the work awake. It owns the assistants, schedules, files and provider sign-ins. You can close the laptop you use to control it. For an automation that needs Calendar, for example, use the Mac that's signed in to Calendar and grant the necessary permissions there.

## Find your computers after sign-in

1. On the computer that runs your main assistant, open **Settings › Sharing & access** and enable **Tailscale HTTPS**. Connect both computers to the same tailnet.
2. Open **Manage computers** beside **Assistants**. Sign in to Patchy if needed. Turn on **Share this computer** and choose your **Main assistant**. Sharing lists the computer and its assistants on your account.
3. On the new computer, sign in with the same Patchy account and company. Patchy lists your computers and asks the main computer for access. Use **Connect** for any others.
4. Check that the codes match, then approve on the computer that will do the work. **Run agents** lets this device read conversations, run agents and schedule work. Those agents keep their usual tools. **Full control** also allows terminal access, file edits and managing other devices. **Custom** lets you pick permissions.
5. Choose **Open Today**. You can use a laptop as a controller without installing a local agent. To run a meetings assistant on it too, choose **+** beside **Assistants** and select the laptop.

If the host is asleep, your main assistant stays visible offline. Wake the host, reconnect Tailscale and try again, or choose **Use locally**. Already paired computers work while Patchy Cloud is unavailable as long as their sessions remain valid. Sign-out removes account connections. Manually paired routes stay separate.

To stop advertising a computer, turn off **Share this computer**. To end an existing session, use **Sharing & access › Authorized clients** on the host. If a computer is lost, explicitly pick a new main assistant. Its old conversations and files stay on the original machine. If you created two assistants with the same name, pick the one to keep as main, then open the other assistant's profile on its own computer to delete it. Check the computer name before confirming.

## Pair manually

1. On that computer, open **Settings › Sharing & access**. Enable **Tailscale HTTPS** for your tailnet or **Network access** on a trusted LAN. Create a pairing link for the address your other computer can reach.
2. On your laptop, choose **Pair a computer** during setup or **Settings › Environments › Add environment**. Choose **Remote link** and paste the full pairing URL into **Host**. Keep the link private. Create a new one for each device.
3. Leave Patchy running on the host. Hover over the computer icon beside an assistant to see where it runs.

Choose **Open Today** during setup to skip installing a local agent. Later you can change **Settings › General › Patchy › New chats and patches run on**. That choice belongs to the laptop. Each existing chat stays where it started. If the chosen host goes offline, reconnect it or pick another one for new work.

Use **+** beside **Assistants** to choose where to create one. Click its name in the chat to edit its memory or set a schedule. Schedules use the host's time zone. **Today** combines results from your connected computers using your local clock.

If you already use SSH, choose **SSH** instead and enter your host or alias. Patchy can start the matching server over SSH. For a schedule that needs to keep running after you disconnect or restart the host, use the background service below.

## Set up an always-on host

Use a signed-in Mac or an x64 Linux machine with glibc, libatomic and a systemd user session. On Linux, enable [lingering](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html) for the account running Patchy so its service runs after logout. While releases are private, sign in with GitHub CLI on the host using an account with repository access. If SSH can't use the Mac's login keychain, run the install command below in Terminal on the Mac first. The next SSH connection reuses that version.

Download `patchy-host.sh` from the [release matching your desktop app](https://github.com/allisonmahmood/patchy-desktop/releases). On the host, in the download folder, run `sh patchy-host.sh install`. Then choose one setup.

**Tailscale only, on a fresh host**. Enable MagicDNS and HTTPS certificates on your tailnet. Run these commands on the host.

```sh
~/.local/bin/patchy-desktop service install
~/.local/bin/patchy-desktop pair --tailscale
```

This keeps the service on loopback and publishes it through [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve). The mapping persists across restarts. Save the removal command printed during setup.

**Trusted local network**. This opens a port on all network interfaces. Anyone who can reach the port can try to pair. Use it only on a network you trust.

```sh
~/.local/bin/patchy-desktop up --lan
~/.local/bin/patchy-desktop pair
```

Paste the pairing URL on your laptop as above. Pairing waits briefly for the service to start. If pairing fails, check `~/.local/bin/patchy-desktop service status` and retry the pairing command. A new link expires after five minutes by default. To add another address later, use **Add route** on the saved environment.

In **Settings › General › Patchy**, sign in for the host. Keep **Preview tunnel** enabled for remote sign-in and local development links. Set up your agent provider on the host too. Run only one host for a given profile. If the host already has an encrypted Patchy Desktop sign-in, keep using Desktop on that machine. To switch to a service, finish signing out in Desktop, quit it, then start the service and sign in again from your laptop. Pages you open on the laptop use its own browser sign-in.

## Let agents work across computers

Pairing a laptop lets you control the host. For an agent on one computer to start work on another, link those computers directly. An agent can choose a linked Mac for a Mac-only test or distribute new tasks across hosts with spare capacity. Existing work stays put.

In **Settings › Environments**, link the computer running the agent to the one where it should start work. Use a Tailscale address or HTTPS URL the first computer can reach directly. Plain HTTP on a LAN works for pairing a laptop, but links between agents require an encrypted connection across machines. You can link in one or both directions. For example, link the home server to the Mac to let an agent on the server ask the Mac to run tests. You can revoke access under **Sharing & access › Authorized clients** on the Mac.

## Update or stop the service

When agents are idle, install the new release's `patchy-host.sh` as above and run `~/.local/bin/patchy-desktop service install` to update the service with its existing network settings. Restarting interrupts active work.

Use `~/.local/bin/patchy-desktop up --no-lan` to stop accepting LAN connections or `~/.local/bin/patchy-desktop service uninstall` to stop and remove the service. Remove any Tailscale Serve mapping separately.
