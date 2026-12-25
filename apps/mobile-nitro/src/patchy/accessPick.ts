import type { AtomCommandResult } from "@patchy-desktop/client-runtime/state/runtime";
import type { RuntimeMode } from "@patchy-desktop/contracts/providerPolicy";
import type * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../state/registry.ts";
import type { ComposerSettings } from "../state/threads.ts";

type Settings = Atom.Writable<ComposerSettings>;

/** Drops a composer's access pick once its thread has it, so changes made elsewhere show. */
export function releaseAccessPick(settings: Settings, saved: RuntimeMode) {
  const { runtimeMode, ...rest } = appAtomRegistry.get(settings);
  if (runtimeMode === saved) appAtomRegistry.set(settings, rest);
}

/**
 * Puts a composer's access pick on its thread before a turn starts: a turn on an existing thread
 * runs with the thread's access and ignores its own. Resolves the failure, or null once the thread
 * has it. The server refuses while Claude works, as its session can't switch; the pick then stays.
 */
export async function saveAccessPick<E>(
  settings: Settings,
  saved: RuntimeMode,
  save: (runtimeMode: RuntimeMode) => Promise<AtomCommandResult<unknown, E>>,
) {
  const { runtimeMode } = appAtomRegistry.get(settings);
  if (runtimeMode === undefined) return null;
  if (runtimeMode !== saved) {
    const result = await save(runtimeMode);
    if (result._tag === "Failure") return result;
  }
  releaseAccessPick(settings, runtimeMode);
  return null;
}
