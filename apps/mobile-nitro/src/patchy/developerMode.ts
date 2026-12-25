// Developer mode shows everything the base app has: its own tabs, projects, source control and the
// terminal. Off, the app is Patchy's everyday screens. It is this device's own setting.
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useSyncExternalStore } from "react";

import { patchyDesktopPlatform } from "../platform/native.ts";
import { appAtomRegistry } from "../state/registry.ts";

const FILE = "patchy.json";

function readSaved(): boolean {
  try {
    const raw = patchyDesktopPlatform().readCacheFileSync(FILE);
    return raw !== undefined && JSON.parse(raw).developerMode === true;
  } catch {
    return false;
  }
}

const developerModeAtom = Atom.make(readSaved).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:patchy:developer-mode"),
);
const overrideAtom = Atom.make<boolean | null>(null).pipe(Atom.keepAlive);

const shownAtom = Atom.make((get) => get(overrideAtom) ?? get(developerModeAtom));

export const useDeveloperMode = () => useAtomValue(shownAtom);
export const isDeveloperMode = () => appAtomRegistry.get(shownAtom);

/**
 * The key App mounts its navigation under. Each mode has navigators of its own, so switching starts
 * a new tree: one can't read the state the other left. Works above the registry's provider.
 */
export const useShellKey = () =>
  useSyncExternalStore(
    (onChange) => appAtomRegistry.subscribe(shownAtom, onChange),
    () => (isDeveloperMode() ? "developer" : "everyday"),
  );

export function setDeveloperMode(developerMode: boolean): void {
  appAtomRegistry.set(overrideAtom, developerMode);
  void patchyDesktopPlatform().writeCacheFile(FILE, JSON.stringify({ developerMode }));
}
