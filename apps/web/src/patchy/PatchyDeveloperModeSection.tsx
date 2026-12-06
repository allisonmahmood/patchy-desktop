// Patchy prototype: Settings › General › Patchy: the account (who the app is signed in as, Sign out
// or Sign in), the developer mode switch, and the settings pages it hides while off.
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { updateClientSettings } from "~/hooks/useSettings";

import { useOpenPatchyPage } from "./openPatchyPage";
import { usePatchyWindow } from "./patchySignIn";
import {
  actionLabel,
  buildingLine,
  type PatchyAction,
  patchyLine,
  windowHasSession,
} from "./patchySignIn.logic";
import { useDeveloperMode, usePatchyStatus } from "./patchyState";
import { runPatchyAction } from "./PatchyWelcomeSection";

/** The account row: where the connection stands in one line, and Sign out or its way back in. */
function PatchyAccountRow() {
  const status = usePatchyStatus();
  const openPage = useOpenPatchyPage();
  const patchyWindow = usePatchyWindow(status?.person ?? null);
  if (status === null) return null;
  const line = patchyLine(status, patchyWindow);
  // Sign out whenever there is something to sign out of: the connection, or any session the window
  // holds (signed in, a step left, deactivated, or one a check couldn't read).
  const action: PatchyAction | null =
    line.action === "retrySignOut" || line.action === "retryWindowLogout"
      ? line.action
      : status.connected || windowHasSession(patchyWindow)
        ? "signOut"
        : line.action;
  const description = line.text;
  return (
    <SettingsRow
      title="Account"
      description={description}
      control={
        action === null ? null : (
          <div className="flex gap-2">
            {[action, ...(line.secondary === undefined ? [] : [line.secondary])].map((each) => (
              <Button
                key={each}
                size="xs"
                variant="outline"
                disabled={status.signingIn}
                onClick={() =>
                  void runPatchyAction(each, "page").then((url) => {
                    if (url !== null) openPage(url);
                  })
                }
              >
                {actionLabel[each]}
              </Button>
            ))}
          </div>
        )
      }
    />
  );
}

/** Building: who this computer builds as, or what stands in the way, with its way out. */
function PatchyBuildingRow() {
  const status = usePatchyStatus();
  const openPage = useOpenPatchyPage();
  const line = status === null ? null : buildingLine(status);
  if (line === null) return null;
  return (
    <SettingsRow
      title="Building"
      description={line.text}
      control={
        line.action === null ? null : (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void runPatchyAction(line.action!, "page").then((url) => {
                if (url !== null) openPage(url);
              })
            }
          >
            {actionLabel[line.action]}
          </Button>
        )
      }
    />
  );
}

export function PatchyDeveloperModeSection() {
  const developerMode = useDeveloperMode();
  return (
    <SettingsSection id="patchy" title="Patchy">
      <PatchyAccountRow />
      <PatchyBuildingRow />
      <SettingsRow
        title="Developer mode"
        description="Show projects, branches, worktrees, terminals, pull requests and the code settings."
        control={
          <Switch
            checked={developerMode}
            onCheckedChange={(checked) =>
              void updateClientSettings({ patchyDeveloperMode: checked })
            }
            aria-label="Developer mode"
          />
        }
      />
    </SettingsSection>
  );
}

const DEVELOPER_SETTINGS_PATHS: ReadonlySet<string> = new Set([
  "/settings/diffs",
  "/settings/projects",
  "/settings/source-control",
  "/settings/worktrees",
]);

/** Outside developer mode, drops the code, source control, worktree and diff pages from the nav. */
export function patchySettingsNavGroups<Group extends { readonly paths: ReadonlyArray<string> }>(
  groups: ReadonlyArray<Group>,
  developerMode: boolean,
): ReadonlyArray<Group> {
  if (developerMode) return groups;
  return groups
    .map((group) => ({
      ...group,
      paths: group.paths.filter((path) => !DEVELOPER_SETTINGS_PATHS.has(path)),
    }))
    .filter((group) => group.paths.length > 0);
}
