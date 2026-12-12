# Patchy desktop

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

## Checking a change

- Run `pnpm check <paths>` for formatting, lint, types and Effect diagnostics. Use `pnpm check` for the whole workspace.
- Run the tests beside what you changed: `pnpm exec vp test run <files>`. Avoid repo-wide runs.
- Format with `pnpm exec vp fmt <paths>`. Run lint through `pnpm exec effect-tsgo vp lint <paths>` to load the Effect plugin.

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Server features are Effect services using `Effect.fn("Service.operation")`.
- Inferred types over annotations. `any` is the enemy.
- No continuously repainting animations.
