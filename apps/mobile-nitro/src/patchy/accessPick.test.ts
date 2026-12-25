import type { RuntimeMode } from "@patchy-desktop/contracts/providerPolicy";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../state/registry.ts";
import type { ComposerSettings } from "../state/threads.ts";
import { saveAccessPick } from "./accessPick.ts";

const composer = (runtimeMode?: RuntimeMode) =>
  Atom.make<ComposerSettings>(runtimeMode === undefined ? {} : { runtimeMode }).pipe(
    Atom.keepAlive,
  );
const pick = (settings: ReturnType<typeof composer>) => appAtomRegistry.get(settings).runtimeMode;

it("saves a pick once, so access lowered elsewhere later stays lowered", async () => {
  const settings = composer("full-access");
  let thread: RuntimeMode = "approval-required";
  const send = () =>
    saveAccessPick(settings, thread, async (runtimeMode) => {
      thread = runtimeMode;
      return AsyncResult.success(null);
    });

  expect(await send()).toBeNull();
  expect(thread).toBe("full-access");

  thread = "approval-required";
  expect(await send()).toBeNull();
  expect(thread).toBe("approval-required");
});

it("keeps the pick for the next message when the server refuses it", async () => {
  const settings = composer("full-access");
  const refusal = AsyncResult.failure(Cause.fail("Stop the current turn"));
  expect(await saveAccessPick(settings, "approval-required", async () => refusal)).toBe(refusal);
  expect(pick(settings)).toBe("full-access");
});

it("keeps a newer pick made while the last one was saving", async () => {
  const settings = composer("full-access");
  await saveAccessPick(settings, "approval-required", async () => {
    appAtomRegistry.set(settings, { runtimeMode: "auto" });
    return AsyncResult.success(null);
  });
  expect(pick(settings)).toBe("auto");
});
