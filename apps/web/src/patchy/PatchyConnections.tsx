// Patchy prototype: outside developer mode the base's Tools page is Connections (Patchy's Tools are
// patches), in plain words, with the app's own Patchy connection as its first row. Hooks:
// SettingsSidebarNav.tsx (nav, search), SettingsBreadcrumb.tsx, ToolsSettingsPanel.tsx,
// McpServerDialog.tsx.
import { useGT } from "gt-react";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { PATCHY_MCP_SERVER_NAME } from "@patchy-desktop/contracts/patchy";

import { SettingsRow } from "~/components/settings/settingsLayout";

import { GrantRows } from "./ConnectionTools";
import { PatchyGlyph } from "./PatchyMark";
import { useDeveloperMode, usePatchyStatus } from "./patchyState";

const TOOLS_PATH = "/settings/tools";
const CONNECTIONS = "Connections";

/** A settings page's own name outside developer mode, where Patchy renames it; else undefined. */
export function patchySettingsLabel(path: string, developerMode: boolean): string | undefined {
  return !developerMode && path === TOOLS_PATH ? CONNECTIONS : undefined;
}

export function usePatchySettingsLabel(path: string): string | undefined {
  return patchySettingsLabel(path, useDeveloperMode());
}

export const DEVELOPER_SETTINGS_PATHS: ReadonlySet<string> = new Set([
  "/settings/diffs",
  "/settings/projects",
  "/settings/source-control",
  "/settings/worktrees",
]);

const developerLabs = new Set([
  "boring-sidebar",
  "boring-sidebar-multiline",
  "delete-old-tool-calls",
  "worktree-fast-checkout",
]);

/** Search finds the page by its Patchy name too, and shows it under that name. */
export function patchySearchItems<
  Item extends { readonly id: string; readonly to: string; readonly title: unknown },
>(items: ReadonlyArray<Item>, developerMode: boolean): ReadonlyArray<Item> {
  if (developerMode) return items;
  return items
    .filter((item) => !DEVELOPER_SETTINGS_PATHS.has(item.to) && !developerLabs.has(item.id))
    .map((item) => (item.to === TOOLS_PATH ? { ...item, title: CONNECTIONS } : item));
}

/** The names a new server can't take: the screen's own, and `patchy`, the app's own connection's. */
export function takenServerNames(configs: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  return new Set([...Object.keys(configs), PATCHY_MCP_SERVER_NAME]);
}

/** `base` in developer mode, Patchy's plainer words outside it. */
export function usePatchyWord(): <Base>(base: Base, plain: string) => Base | string {
  const developerMode = useDeveloperMode();
  return (base, plain) => (developerMode ? base : plain);
}

/**
 * Patchy as the screen's first row: connected through the app, as whom, or not signed in. It is the
 * app's own connection, not one of the screen's servers, so it has no Edit or Remove; signing in and
 * out is Settings › General › Patchy.
 */
export function PatchyConnectionRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const status = usePatchyStatus(environmentId);
  if (status === null) return <GrantRows environmentId={environmentId} />;
  const who =
    status.person === null
      ? null
      : status.company === null
        ? status.person
        : `${status.person} at ${status.company}`;
  return (
    <>
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-2">
            <PatchyGlyph className="size-4 shrink-0" />
            Patchy
          </span>
        }
        description={
          status.connected
            ? who === null
              ? gt`Connected through the app`
              : gt`Connected through the app as ${{ who }}`
            : gt`Not signed in`
        }
      />
      <GrantRows environmentId={environmentId} />
    </>
  );
}
