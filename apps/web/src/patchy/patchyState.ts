// Patchy prototype: the connection status, the company's patches and developer mode, for the shell.
// Status and patches come from the primary environment's server (patchy.status, patchy.listPatches).
import {
  isPatchyAddress,
  type PatchyPatch,
  type PatchyStatus,
  type ScopedThreadRef,
} from "@patchy-desktop/contracts";
import { AsyncResult } from "effect/reactivity";
import { create } from "zustand";

import { isElectron } from "~/env";
import { getClientSettings, useClientSettings } from "~/hooks/useSettings";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";

/** Off: the plain Patchy shell. On: everything the base app shows. */
export function useDeveloperMode(): boolean {
  return useClientSettings((settings) => settings.patchyDeveloperMode);
}

export function isDeveloperMode(): boolean {
  return getClientSettings().patchyDeveloperMode;
}

export function usePatchyStatus(): PatchyStatus | null {
  const environmentId = usePrimaryEnvironmentId();
  return useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.patchyStatus({ environmentId, input: {} }),
  ).data;
}

export function usePatchyPatches() {
  const environmentId = usePrimaryEnvironmentId();
  return useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.patchyPatches({ environmentId, input: {} }),
  );
}

/** The status already loaded for the primary environment, for code outside React. */
export function readPatchyStatus(): PatchyStatus | null {
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  if (environmentId === null) return null;
  return AsyncResult.getOrElse(
    appAtomRegistry.get(serverEnvironment.patchyStatus({ environmentId, input: {} })),
    () => null,
  );
}

/**
 * Whether this app's own browser profile is signed in to Patchy. The app signs it in itself at
 * startup (PatchySessionHost), so "checking" is brief; Patchy pages wait for it. The browser client
 * has no profile of its own and starts signed out.
 */
export const usePatchySession = create<{
  readonly state: "checking" | "signedIn" | "signedOut";
}>(() => ({ state: isElectron ? "checking" : "signedOut" }));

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
  return patches
    .filter((patch) => url === patch.address || url.startsWith(`${patch.address}/`))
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
export function usePatchyAddress(url: string): string | null {
  const status = usePatchyStatus();
  return url && status?.connected === true && isPatchyAddress(url, status.instanceUrl) ? url : null;
}

/** A readable title for a Patchy address beside a chat, or null when it is not a Patchy page. */
export function usePatchyPageTitle(url: string): string | null {
  const status = usePatchyStatus();
  const patches = usePatchyPatches().data?.patches ?? [];
  const developerMode = useDeveloperMode();
  if (url && status?.connected === true && !developerMode && isLoopbackAddress(url)) {
    return "Preview";
  }
  if (!url || !isPatchyAddress(url, status?.instanceUrl ?? null)) return null;
  const patch = patchForAddress(patches, url);
  if (patch) return patch.title;
  try {
    const path = new URL(url).pathname;
    return path === "/" || path === "" ? "All patches" : "Patchy";
  } catch {
    return "Patchy";
  }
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
