// Which of the base's settings show outside Developer mode, and the Developer mode switch itself.
// Hook: features/settings/SettingsScreen.tsx, over the list it builds.
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../i18n/messages.ts";
import { setDeveloperMode, isDeveloperMode } from "./developerMode.ts";
import { settingsOpenAtom } from "./navigation.ts";
import { environmentPresentations } from "../state/environments.ts";
import { appAtomRegistry } from "../state/registry.ts";

/** The everyday ones: the computers, how the app looks and sounds, usage and About. */
const EVERYDAY = new Set([
  "environments",
  "access",
  "appearance",
  "voice",
  "providers",
  "archive",
  "about",
]);

/** `base` in Developer mode, Patchy's plainer words outside it, as the desktop's usePatchyWord. */
export const patchyWord = (base: string, plain: string): string =>
  isDeveloperMode() ? base : plain;

/** What a computer's own page is titled. */
export const computerName = (environmentId: EnvironmentId): string | undefined =>
  appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))?.entry.target.label;

interface Row {
  readonly id: string;
  readonly title: string;
}
interface Section<R extends Row> {
  readonly title?: string;
  readonly rows: ReadonlyArray<R>;
}

/** Sign-in and sharing through the base's hosted service don't exist here, in either mode. */
const NEVER = new Set(["account", "notifications"]);

/** `makeRow` types the switch's row as the list's own rows. */
export function patchySettings<R extends Row>(
  sections: ReadonlyArray<Section<R>>,
  m: MessageResolver,
  makeRow: (row: {
    readonly id: string;
    readonly icon: string;
    readonly title: string;
    readonly open: () => void;
  }) => R,
): ReadonlyArray<Section<R>> {
  const developerMode = isDeveloperMode();
  const kept = sections.flatMap((section) => {
    const rows = section.rows
      .filter((row) => !NEVER.has(row.id) && (developerMode || EVERYDAY.has(row.id)))
      // The base calls a connected computer an environment.
      .map((row) => (row.id === "environments" ? { ...row, title: m(msg("Computers")) } : row));
    return rows.length === 0 ? [] : [{ ...section, rows }];
  });
  const developer = makeRow({
    id: "patchy-developer-mode",
    icon: "hammer",
    title: developerMode ? m(msg("Turn off Developer mode")) : m(msg("Turn on Developer mode")),
    open: () => {
      appAtomRegistry.set(settingsOpenAtom, false);
      setDeveloperMode(!developerMode);
    },
  });
  // The way back comes first, for someone who turned it on without meaning to.
  return developerMode ? [{ rows: [developer] }, ...kept] : [...kept, { rows: [developer] }];
}
