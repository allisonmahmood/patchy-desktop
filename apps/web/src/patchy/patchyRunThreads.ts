// Patchy prototype: outside developer mode, schedules' run threads (where an assistant's scheduled
// runs happen) stay out of the sidebar and the command palette; a card opens one. The list comes
// from each computer (patchy.listRunThreads), asked again when its threads change.
// Hooks: Sidebar.tsx (through useRecentThreads), CommandPalette.tsx.
import { createEnvironmentRpcQueryAtomFamily } from "@patchy-desktop/client-runtime/state/runtime";
import { persistQuery } from "@patchy-desktop/client-runtime/state/query-persistence";
import type { ScopedThreadRef } from "@patchy-desktop/contracts/environment";
import { RunThreadList } from "@patchy-desktop/contracts/patchy";
import { WS_METHODS } from "@patchy-desktop/contracts/rpc";
import * as Atom from "effect/reactivity/Atom";

import { useCommandPaletteThreadItems } from "~/components/CommandPaletteThreadItems";
import { connectionAtomRuntime } from "~/connection/runtime";
import { getClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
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
const NONE: ReadonlySet<string> = new Set();

/** Whether a thread is a schedule's run thread, whatever the mode. Read once in an event. */
export const readIsRunThread = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(hiddenKeys).has(`${thread.environmentId}:${thread.threadId}`);

function useHiddenRunThreadKeys(): ReadonlySet<string> {
  // Read in both modes: the menus ask which threads are runs in either (readIsRunThread).
  const hidden = useAtomValue(hiddenKeys);
  return useDeveloperMode() ? NONE : hidden;
}

type Listed = { readonly environmentId: string; readonly id: string };

const without = <T extends Listed>(threads: ReadonlyArray<T>, hidden: ReadonlySet<string>) =>
  hidden.size === 0
    ? threads
    : threads.filter((thread) => !hidden.has(`${thread.environmentId}:${thread.id}`));

/** Threads for a list, run threads left out unless developer mode is on. */
export const useWithoutRunThreads = <T extends Listed>(threads: ReadonlyArray<T>) =>
  without(threads, useHiddenRunThreadKeys());

/** The same, read once in an event. The palette's own rows keep the list loaded. */
export const readWithoutRunThreads = <T extends Listed>(threads: ReadonlyArray<T>) =>
  getClientSettings().patchyDeveloperMode
    ? threads
    : without(threads, appAtomRegistry.get(hiddenKeys));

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
