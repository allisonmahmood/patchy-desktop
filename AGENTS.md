# Patchy Desktop

Patchy Desktop is a standalone app for people who want to work with their own agents. Start with
the person's job, such as asking about sales and opening the deals behind the answer. Everyday
work should require no terminal, repository or knowledge of how agents connect. Keep developer
controls behind Developer mode. Preserve the person's choice of agent, model and subscription.

## Where to work

- Start product branches from `main`. The `desktop-base` branch contains only renamed upstream
  snapshots. Keep the merge history when updating the base. Never push a snapshot to `main`.
- On the product branch, read [PATCHY.md](PATCHY.md) before changing an integration. Keep product
  code under `patchy/`, keep hooks in base files small and update the hook list there.
- Patchy Cloud is a separate repository. Cloud owns identity, access, published patches, data and
  the tools each patch exposes to agents. Desktop owns local conversations, assistants, schedules
  and how people open those patches. Use Cloud's published interfaces. Keep local test accounts,
  browser profiles and project folders separate from personal ones.
- Use `pnpm patchy:desktop` for development on product branches. Keep `pnpm patchy:app` for the
  person using their own account. Never start it for a test.

A Node WebSocket server (`apps/server`) wraps provider CLIs and agents and serves a React client
(`apps/web`); `apps/desktop` is the Electron shell that bundles both. Shared wire contracts live in
`packages/contracts`, shared runtime code in `packages/shared` and `packages/client-runtime`.

## Do not hurt the machine

1. **Never kill by pattern.** No `pkill -f`, no `kill` of a PID found by matching a name or path.
   Kill only a PID you started, after checking `/proc/<pid>/cwd`.
2. **Never write a live install.** `~/.patchy-desktop` may be someone's real data. Run dev servers
   with their own home: `node scripts/dev-runner.ts dev --home-dir <dir>` (inside a git worktree
   the default is the worktree's own `.patchy-desktop`).
3. **Never bake in origins.** Do not set `VITE_HTTP_URL` or `VITE_WS_URL` for dev; Vite proxies the
   backend.

## Development

- Desktop and Web actions share this checkout's ignored `.patchy-desktop/`. Let background setup
  finish before installing or launching. Look there for `setup-running`, `setup-done` or `setup-failed`.
- For client verification use `test-patchy-desktop`. For PR footage use `record-feature-clip`.
- Before writing Effect code, read `scripts/node_modules/effect/AGENTS.md`. The adjacent `src/`
  and `ai-docs/` match the installed version. Treat these pnpm references as read-only.

## Checking a change

- On product branches run `pnpm patchy:guard` and the focused tests. For changes to the Cloud
  connection, run the local Brightline check in [PATCHY.md](PATCHY.md).

- Run `pnpm check <paths>` for formatting, lint, types and Effect diagnostics. Use `pnpm check` for the whole workspace.
- Run the tests beside what you changed: `pnpm exec vp test run <files>`. Avoid repo-wide runs.
- Format with `pnpm exec vp fmt <paths>`. Run lint through `pnpm exec effect-tsgo vp lint <paths>` to load the Effect plugin.

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Server features are Effect services using `Effect.fn("Service.operation")`.
- Inferred types over annotations. `any` is the enemy.
- No continuously repainting animations.
