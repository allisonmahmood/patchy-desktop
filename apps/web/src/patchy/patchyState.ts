// Patchy prototype: the connection status, the company's patches and developer mode, for the shell,
// from each computer. The server pushes the status whenever it changes, so a
// sign-in, a sign-out or an ended connection reaches every screen live and nothing ticks while the
// app sits idle; the patches follow its generation.
import { mSource as m, msg } from "gt-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import type { ScopedThreadRef } from "@patchy-desktop/contracts/environment";
import {
  isPatchyAddress,
  type PatchyPatch,
  type PatchyStatus,
} from "@patchy-desktop/contracts/patchy";
import { WS_METHODS } from "@patchy-desktop/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";
import { create } from "zustand";

import type { WindowCheck } from "./patchySignIn.logic";
import { patchSettings } from "./patchyIconEditor";

import { connectionAtomRuntime } from "~/connection/runtime";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "~/state/environments";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";

/** The status the server pushes: now, then whenever it changes. */
export const patchyStatusSubscription = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:patchy:status",
    tag: WS_METHODS.patchySubscribeStatus,
  },
);

/**
 * Asked again on every connection generation and every reconnection, never on a timer; the sidebar
 * also refreshes it when a turn settles (it may have published), when the window regains focus,
 * and on its own refresh.
 */
const patchyPatchesQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:patches",
  tag: WS_METHODS.patchyListPatches,
  staleTimeMs: 10_000,
  refreshTrigger: ({ environmentId }) =>
    Atom.make(
      (get) =>
        AsyncResult.getOrElse(
          get(patchyStatusSubscription({ environmentId, input: {} })),
          () => null,
        )?.generation ?? -1,
    ),
});

export const patchySignIn = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:sign-in",
  tag: WS_METHODS.patchySignIn,
});
export const patchyCancelSignIn = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:cancel-sign-in",
  tag: WS_METHODS.patchyCancelSignIn,
});
/** The window's sign-in a browser sign-in's exchange handed over, taken once (a credential). */
export const patchyTakeWindowSignIn = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:take-window-sign-in",
  tag: WS_METHODS.patchyTakeWindowSignIn,
});
export const patchySignOut = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:sign-out",
  tag: WS_METHODS.patchySignOut,
});
/** Tells the server the window's logout after a sign-out finished. */
export const patchyWindowLoggedOut = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:window-logged-out",
  tag: WS_METHODS.patchyWindowLoggedOut,
});
/** Sets building up as far as it can; the pushed status follows. */
export const patchySetUpBuilding = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:set-up-building",
  tag: WS_METHODS.patchySetUpBuilding,
});
/** Stops adding this computer part-way. */
export const patchyCancelBuildingSetup = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:cancel-building-setup",
  tag: WS_METHODS.patchyCancelBuildingSetup,
});
/** Asks Patchy whether this computer's login still works (New patch opening). */
export const patchyRecheckBuilding = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:recheck-building",
  tag: WS_METHODS.patchyRecheckBuilding,
});
/** The tool list asked of Patchy now, skipping the server's short cache (Try again). */
export const patchyListPatchesNow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:list-patches-now",
  tag: WS_METHODS.patchyListPatches,
});

/** Off: the plain Patchy shell. On: everything the base app shows. */
export function useDeveloperMode(): boolean {
  return useClientSettings((settings) => settings.patchyDeveloperMode);
}

export function isDeveloperMode(): boolean {
  return getClientSettings().patchyDeveloperMode;
}

/** New chats and projects use the chosen host. Existing work keeps its own computer. */
export function useWorkComputer() {
  const preferred = useClientSettings((settings) => settings.patchyWorkComputer);
  const primary = usePrimaryEnvironmentId();
  return preferred ?? primary;
}

export function usePatchyStatus(host?: EnvironmentId | null): PatchyStatus | null {
  const primary = usePrimaryEnvironmentId();
  const environmentId = host === undefined ? primary : host;
  return useEnvironmentQuery(
    environmentId === null ? null : patchyStatusSubscription({ environmentId, input: {} }),
  ).data;
}

// Keep the window's own signed-in company. A controller without an account can browse the
// selected host's catalog. The host never supplies the window's browser login.
export function useToolComputer() {
  const primary = usePrimaryEnvironmentId();
  const local = usePatchyStatus(primary);
  const preferred = useWorkComputer();
  const connected = useConnectedEnvironmentIds();
  const fallback =
    !local?.connected &&
    preferred !== null &&
    preferred !== primary &&
    connected.includes(preferred)
      ? preferred
      : null;
  const work = usePatchyStatus(fallback);
  return work?.connected ? fallback : primary;
}

/** Bypass the short server cache after editing an icon or retrying a failed connection. */
export async function refreshPatchyPatches(
  environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom),
) {
  if (environmentId === null) return;
  await runAtomCommand(
    appAtomRegistry,
    patchyListPatchesNow,
    {
      environmentId,
      input: { refresh: true },
    },
    { reportFailure: false },
  );
  appAtomRegistry.refresh(patchyPatchesQuery({ environmentId, input: {} }));
}

/**
 * The company's patches, only while they were read as the connection the status has now: a list
 * from before a sign-in, sign-out or ending is never shown, here or on any screen that reads it.
 */
export function usePatchyPatches(host?: EnvironmentId | null) {
  const primary = usePrimaryEnvironmentId();
  const environmentId = host === undefined ? primary : host;
  const status = usePatchyStatus(environmentId);
  const query = useEnvironmentQuery(
    environmentId === null ? null : patchyPatchesQuery({ environmentId, input: {} }),
  );
  const current =
    query.data !== null &&
    query.data !== undefined &&
    status?.connected === true &&
    query.data.generation === status.generation;
  return { ...query, data: current ? query.data : null };
}

/** The status already loaded for this computer, for code outside React. */
export function readPatchyStatus(
  environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom),
): PatchyStatus | null {
  if (environmentId === null) return null;
  return AsyncResult.getOrElse(
    appAtomRegistry.get(patchyStatusSubscription({ environmentId, input: {} })),
    () => null,
  );
}

/** Who this app's own window is signed in to Patchy as, read from Patchy's own page. */
export interface PatchyWindowAccount {
  readonly name: string | null;
  readonly email: string | null;
}

/**
 * Whether this app's own browser profile is signed in to Patchy, and as whom. PatchySessionHost
 * checks it on Patchy's own Home whenever the connection changes, so "checking" is brief; Patchy
 * pages wait for it. With no instance there is nothing to check, and the browser client has no
 * profile of its own: both read signed out.
 */
export const usePatchySession = create<{
  readonly state: "checking" | WindowCheck;
  readonly account: PatchyWindowAccount | null;
  /** Whether a check has finished since the app connected; only the first one holds pages back. */
  readonly checked: boolean;
  /** The check wanted now, and the last one that settled; a superseded check's answer is dropped. */
  readonly wanted: string | null;
  readonly settled: string | null;
}>(() => ({ state: "signedOut", account: null, checked: false, wanted: null, settled: null }));

/** Asks PatchySessionHost to check the window's sign-in again (after it signed in on its own). */
export const usePatchyWindowRecheck = create<{ readonly count: number }>(() => ({ count: 0 }));

export function recheckPatchyWindow() {
  usePatchyWindowRecheck.setState((state) => ({ count: state.count + 1 }));
}

/**
 * The window's sign-in as the person sees it: the check's answer, or signed in as someone else.
 * Patchy reports no email for the connection, so "someone else" is a different name; the same name
 * isn't proof it is the same person.
 */
export function windowSignIn(
  session: {
    readonly state: "checking" | WindowCheck;
    readonly account: PatchyWindowAccount | null;
  },
  person: string | null,
): "checking" | "otherAccount" | WindowCheck {
  if (session.state !== "signedIn") return session.state;
  const name = session.account?.name?.trim() ?? null;
  return person !== null && name !== null && name !== person.trim() ? "otherAccount" : "signedIn";
}

/** Where the person was when they opened a tool full-window: closing it returns there. */
export const usePatchyCameFrom = create<{
  readonly href: string | null;
  readonly threadRef: ScopedThreadRef | null;
}>(() => ({ href: null, threadRef: null }));

/** The patch an address belongs to: the longest patch address it starts with. */
export function patchForAddress(
  patches: ReadonlyArray<PatchyPatch>,
  url: string,
): PatchyPatch | undefined {
  const address = url.split(/[?#]/, 1)[0]!;
  return patches
    .filter((patch) => address === patch.address || address.startsWith(`${patch.address}/`))
    .toSorted((a, b) => b.address.length - a.address.length)[0];
}

/** A patch's dev loop serves on a loopback address; outside developer mode it reads as "Preview". */
function isLoopbackAddress(url: string): boolean {
  try {
    const { hostname, protocol } = new URL(url);
    return protocol === "http:" && (hostname === "127.0.0.1" || hostname === "localhost");
  } catch {
    return false;
  }
}

/** The address when it is a page on the connected Patchy instance, else null. */
export function usePatchyAddress(url: string, environmentId: EnvironmentId): string | null {
  const status = usePatchyStatus(environmentId);
  return url && status?.connected === true && isPatchyAddress(url, status.instanceUrl) ? url : null;
}

/** A Patchy page's header, full-window or beside a chat. */
export function usePatchyPage(
  url: string,
  environmentId: EnvironmentId | null,
): { title: string; patch?: PatchyPatch } | null {
  const status = usePatchyStatus(environmentId);
  const patches = usePatchyPatches(environmentId).data?.patches ?? [];
  const developerMode = useDeveloperMode();
  const path = isPatchyAddress(url, status?.instanceUrl ?? null) ? new URL(url).pathname : null;
  const settings = path === null ? null : patchSettings(path);
  const editing = settings?.editingIcon ? settings.name : null;
  // Cloud redirects out of the editor on save. Closing the tab also ends the edit.
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- Cloud saves in the signed-in browser
  useEffect(() => {
    if (editing) return () => void refreshPatchyPatches(environmentId);
  }, [editing, environmentId]);
  if (path !== null) {
    const patch = settings
      ? patches.find((entry) => entry.name === settings.name)
      : patchForAddress(patches, url);
    if (patch) return { title: patch.title, patch };
  }
  if (url && status?.connected === true && !developerMode && isLoopbackAddress(url)) {
    return { title: m(msg("Preview")) };
  }
  if (path === null) return null;
  return { title: path === "/" || path === "" ? m(msg("All patches")) : "Patchy" };
}

/** A patch's project: its folder sits directly in the projects folder. Its name is the patch's. */
export function isPatchProjectRoot(workspaceRoot: string, projectsFolder: string | null): boolean {
  if (projectsFolder === null) return false;
  const parent = workspaceRoot.replace(/[/\\]+$/, "").replace(/[/\\][^/\\]*$/, "");
  return parent === projectsFolder.replace(/[/\\]+$/, "");
}

const SEEN_KEY = "patchy:seen-patches";

interface SeenState {
  /** Every patch id this person's list has held; null before the first list loads. */
  readonly seen: ReadonlySet<string> | null;
  /** Patches that appeared after the first list and have not been opened yet. */
  readonly unopened: ReadonlySet<string>;
}

function loadSeen(): SeenState {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    if (raw === null) return { seen: null, unopened: new Set() };
    const stored = JSON.parse(raw) as { seen: Array<string>; unopened: Array<string> };
    return { seen: new Set(stored.seen), unopened: new Set(stored.unopened) };
  } catch {
    return { seen: null, unopened: new Set() };
  }
}

/**
 * Which patches get the new dot. The first list loaded counts as seen, so only a patch that
 * appears later (just published, or newly shared) is new, until it is first opened.
 */
export const usePatchySeen = create<SeenState>(loadSeen);

function setSeen(next: SeenState) {
  usePatchySeen.setState(next);
  try {
    localStorage.setItem(
      SEEN_KEY,
      JSON.stringify({ seen: [...(next.seen ?? [])], unopened: [...next.unopened] }),
    );
  } catch {
    // Without storage the dots last for this window only.
  }
}

/** Records a loaded list: patches not in any earlier list are new until opened. */
export function notePatchyList(patches: ReadonlyArray<PatchyPatch>) {
  const { seen, unopened } = usePatchySeen.getState();
  // A signed-out window's empty list is no baseline: the first real list counts as seen.
  if (seen === null && patches.length === 0) return;
  const fresh = seen === null ? [] : patches.filter((patch) => !seen.has(patch.id));
  if (seen !== null && fresh.length === 0) return;
  setSeen({
    seen: new Set([...(seen ?? []), ...patches.map((patch) => patch.id)]),
    unopened: new Set([...unopened, ...fresh.map((patch) => patch.id)]),
  });
}

export function notePatchyOpened(patchId: string) {
  const state = usePatchySeen.getState();
  if (!state.unopened.has(patchId)) return;
  const unopened = new Set(state.unopened);
  unopened.delete(patchId);
  setSeen({ ...state, unopened });
}
