---
name: test-patchy-desktop
description: Verify Patchy Desktop behavior in an isolated web or Electron dev session. Use for UI checks, replaying agent turns, and local Brightline integration tests.
---

# Test Patchy Desktop

Run from the product checkout. If `.patchy-desktop/setup-running` exists, let the setup action finish. Read `setup-failed` there on failure. Use the pinned Node and pnpm versions. A manual checkout needs `pnpm install --frozen-lockfile`.

Use fictional data. Get permission before browser or computer use unless the user requested it. Reuse only this task's dev session. The launchers share state within a checkout, so stop one before switching clients. Check for explicit environment overrides pointing outside the dev root printed by `node scripts/patchy-dev-root.mjs`. Never test with `pnpm patchy:app` or a personal account.

## Choose the smallest proof

- **Chat and shared UI** — Start `pnpm patchy:web`. Read the ports and home from the dev runner. Use the full startup pairing URL once in the Browser panel. If it expires, run `node apps/server/src/bin.ts pair --base-dir "$(node scripts/patchy-dev-root.mjs)/home"` using the actual home from the runner if overridden. Keep pairing links out of screenshots and logs you share.
- **Agent turns** — In the paired web client, select a disposable project first (use Developer mode to add one if needed). Press Ctrl+Alt+Shift+R or use `window.pddev.replayScenarios()` and `await window.pddev.replay("showcase")` in the page. Try `approval`, `bench-stream` or `bench-heavy` for specific cases. Replay drives recorded turns without billing a provider. It does not prove a live provider or Cloud integration. The bundled Electron server skips Replay.
- **Native windows and embedded pages** — Start `pnpm patchy:desktop`. For an approved capture, choose an unused local port, set `PATCHY_DESKTOP_DESKTOP_REMOTE_DEBUGGING_PORT` when launching, then use `pnpm patchy:cdp-shot <output.png> --port <port>` only on the instance you started.
- **Cloud discovery and tools** — Follow [Check against local Cloud](../../../PATCHY.md#check-against-local-cloud) with a disposable Brightline checkout and the Jordan account. Confirm the integration test ran. It skips without `PATCHY_TEST_BRIGHTLINE`. Keep the connection file and CLI state private.

Exercise the changed flow and its way back. Inspect the result, including unexpected errors. Report which client and scenario you tried and anything unverified. Close tabs you opened and stop only processes you started, using their retained sessions.
