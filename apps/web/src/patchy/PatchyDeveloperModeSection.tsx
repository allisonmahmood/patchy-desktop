// Patchy prototype: Settings › General › Patchy: the account (who the app is signed in as, Sign out
// or Sign in), the developer mode switch, and the settings pages it hides while off.
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import { Switch } from "~/components/ui/switch";
import { updateClientSettings } from "~/hooks/useSettings";

import { useOpenPatchyPage } from "./openPatchyPage";
import { usePatchyWindowLogout } from "./patchySignIn";
import { actionLabel, type PatchyAction, patchyLine, signInPageOf } from "./patchySignIn.logic";
import { useDeveloperMode, usePatchySession, usePatchyStatus, windowSignIn } from "./patchyState";
import { runPatchyAction } from "./PatchyWelcomeSection";

/** The account row: where the connection stands in one line, and Sign out or its way back in. */
function PatchyAccountRow() {
  const status = usePatchyStatus();
  const session = usePatchySession();
  const openPage = useOpenPatchyPage();
  const windowLogout = usePatchyWindowLogout((state) => state.outcome);
  if (status === null) return null;
  const line = patchyLine(
    status,
    windowSignIn(session, status.person),
    session.account?.name ?? null,
    signInPageOf(null),
  );
  const action: PatchyAction | null = status.connected ? "signOut" : line.action;
  const description =
    windowLogout === "failed" && !status.connected
      ? "Signed out here, but this window couldn't sign out of Patchy."
      : line.text;
  return (
    <SettingsRow
      title="Account"
      description={description}
      control={
        action === null ? null : (
          <Button
            size="xs"
            variant="outline"
            disabled={status.signingIn}
            onClick={() =>
              void runPatchyAction(action, "page").then((url) => {
                if (url !== null) openPage(url);
              })
            }
          >
            {actionLabel[action]}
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
