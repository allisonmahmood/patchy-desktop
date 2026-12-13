// Patchy prototype: outside developer mode, schedules' run threads (where an assistant's scheduled
// runs happen) stay out of the sidebar and the command palette; a card opens one. The list comes
// from each computer (patchy.listRunThreads), asked again when its threads change.
// Hooks: Sidebar.tsx (through useRecentThreads), CommandPalette.tsx.
import { createEnvironmentRpcQueryAtomFamily } from "@patchy-desktop/client-runtime/state/runtime";
import { persistQuery } from "@patchy-desktop/client-runtime/state/query-persistence";
import { RunThreadList, WS_METHODS } from "@patchy-desktop/contracts";
import { Atom } from "effect/reactivity";

import { useCommandPaletteThreadItems } from "~/components/CommandPaletteThreadItems";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useAtomValue } from "@effect/atom-react";
import { computerRows } from "./patchyComputers";
import { environmentThreadShells } from "~/state/threads";
import { useDeveloperMode } from "./patchyState";

const runThreadsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:run-threads",
  tag: WS_METHODS.listRunThreads,
  persistence: persistQuery(RunThreadList),
  staleTimeMs: 5_000,
  // A new run thread is a new thread: the list is asked again before a row could linger.
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) => get(environmentThreadShells.environmentThreadRefsAtom(environmentId)).length,
    ),
});

const runThreads = computerRows(
  (environmentId) => runThreadsQuery({ environmentId, input: {} }),
  (data) => data.threads,
  { keepOffline: true },
);

export function useRunThreadList() {
  return useAtomValue(runThreads);
}

const hiddenKeys = Atom.make(
  (get) => new Set(get(runThreads).map((thread) => `${thread.environmentId}:${thread.threadId}`)),
);
const none = Atom.make(new Set<string>());

function useHiddenRunThreadKeys(): ReadonlySet<string> {
  return useAtomValue(useDeveloperMode() ? none : hiddenKeys);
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
