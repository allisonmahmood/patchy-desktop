// Patchy prototype: outside developer mode, schedules' run threads (where an assistant's scheduled
// runs happen) stay out of the sidebar and the command palette; a card opens one. The list comes
// from the primary environment's server (patchy.listRunThreads), asked again when its threads change.
// Hooks: Sidebar.tsx (through useRecentThreads), CommandPalette.tsx.
import { createEnvironmentRpcQueryAtomFamily } from "@patchy-desktop/client-runtime/state/runtime";
import { WS_METHODS } from "@patchy-desktop/contracts";
import { Atom } from "effect/reactivity";

import { useCommandPaletteThreadItems } from "~/components/CommandPaletteThreadItems";
import { connectionAtomRuntime } from "~/connection/runtime";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { environmentThreadShells } from "~/state/threads";
import { useDeveloperMode } from "./patchyState";

const runThreadsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:run-threads",
  tag: WS_METHODS.listRunThreads,
  staleTimeMs: 5_000,
  // A new run thread is a new thread: the list is asked again before a row could linger.
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) => get(environmentThreadShells.environmentThreadRefsAtom(environmentId)).length,
    ),
});

/** Every run thread with its assistant and schedule, whatever the mode (Today names who asks). */
export function useRunThreadList() {
  const environmentId = usePrimaryEnvironmentId();
  return (
    useEnvironmentQuery(
      environmentId === null ? null : runThreadsQuery({ environmentId, input: {} }),
    ).data?.threads ?? []
  );
}

/** `<environment>:<thread>` of every run thread to leave out; none in developer mode. */
function useHiddenRunThreadKeys(): ReadonlySet<string> {
  const developerMode = useDeveloperMode();
  const environmentId = usePrimaryEnvironmentId();
  const threads =
    useEnvironmentQuery(
      developerMode || environmentId === null
        ? null
        : runThreadsQuery({ environmentId, input: {} }),
    ).data?.threads ?? [];
  return new Set(threads.map((thread) => `${environmentId}:${thread.threadId}`));
}

/** Threads for a list, run threads left out unless developer mode is on. */
export function useWithoutRunThreads<
  T extends { readonly environmentId: string; readonly id: string },
>(threads: ReadonlyArray<T>): ReadonlyArray<T> {
  const hidden = useHiddenRunThreadKeys();
  return hidden.size === 0
    ? threads
    : threads.filter((thread) => !hidden.has(`${thread.environmentId}:${thread.id}`));
}

/**
 * The palette's thread rows and message matches (`thread:<environment>:<thread>`), run threads left
 * out the same way.
 */
export function usePaletteThreadItems(input: Parameters<typeof useCommandPaletteThreadItems>[0]) {
  const items = useCommandPaletteThreadItems(input);
  const hidden = useHiddenRunThreadKeys();
  if (hidden.size === 0) return items;
  const shown = (item: { readonly value: string }) =>
    !(item.value.startsWith("thread:") && hidden.has(item.value.slice("thread:".length)));
  return {
    ...items,
    threadItems: items.threadItems.filter(shown),
    threadMessageItems: items.threadMessageItems.filter(shown),
  };
}
