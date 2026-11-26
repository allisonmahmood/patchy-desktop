# Patchy desktop

The Patchy desktop app: a local server that runs your own coding agents (Claude, Codex and others),
a React client for it, and an Electron shell that bundles both. It is a prototype, private to
Patchy.

```sh
pnpm install
pnpm dev:desktop   # Electron app
pnpm dev           # server and browser client
```

To try the Patchy prototype (your agent with your company's patches beside it), see
[PATCHY.md](PATCHY.md).

The app keeps its data in `~/.patchy-desktop` unless `PATCHY_DESKTOP_HOME` or `--home-dir` says
otherwise. `third-party-licenses/` holds the licences of the open-source code it is built on.
