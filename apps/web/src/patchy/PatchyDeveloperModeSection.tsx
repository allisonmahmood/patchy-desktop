// Patchy prototype: Settings › General › Patchy: the account (who the app is signed in as, Sign out
// or Sign in), how long a finished chat stays in Recent, the developer mode switch, and the settings
// pages and heading it hides while off.
import { msg, useGT } from "gt-react";
import { Fragment } from "react";
import { m } from "~/i18n/messages";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "~/state/environments";
import { SettingsRow, SettingsSection } from "~/components/settings/settingsLayout";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "~/components/settings/useScopedSettings";
import { Button } from "~/components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { updateClientSettings } from "~/hooks/useSettings";

import { useComputerChoices } from "./PatchyComputer";
import { PatchyRemoteAccount } from "./PatchyRemoteAccount";
import { useOpenPatchyPage } from "./openPatchyPage";
import { usePatchyWindow } from "./patchySignIn";
import {
  actionLabel,
  buildingLine,
  type PatchyAction,
  patchyLine,
  windowHasSession,
} from "./patchySignIn.logic";
import { useDeveloperMode, usePatchyStatus, useWorkComputer } from "./patchyState";
import { choiceFromKey, choiceKey, recentWindowChoices } from "./patchyUpkeep.logic";
import { runPatchyAction } from "./PatchyWelcomeSection";

/** The account row: where the connection stands in one line, and Sign out or its way back in. */
function PatchyAccountRow() {
  const gt = useGT();
  const status = usePatchyStatus();
  const openPage = useOpenPatchyPage();
  const patchyWindow = usePatchyWindow(status?.person ?? null);
  if (status === null) return null;
  const line = patchyLine(status, patchyWindow);
  // Sign out whenever there is something to sign out of: the connection, or any session the window
  // holds (signed in, a step left, deactivated, or one a check couldn't read). A sign-in waiting on
  // the person's browser keeps its own way out.
  const action: PatchyAction | null =
    line.action === "retrySignOut" ||
    line.action === "retryWindowLogout" ||
    line.action === "openBrowserAgain"
      ? line.action
      : status.connected || windowHasSession(patchyWindow)
        ? "signOut"
        : line.action;
  const waiting = line.action === "openBrowserAgain";
  const description = line.text;
  return (
    <SettingsRow
      title={gt`Account`}
      description={description}
      control={
        action === null ? null : (
          <div className="flex gap-2">
            {[action, ...(line.secondary === undefined ? [] : [line.secondary])].map((each) => (
              <Button
                key={each}
                size="xs"
                variant="outline"
                disabled={status.signingIn && !waiting}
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
  const gt = useGT();
  const status = usePatchyStatus();
  const openPage = useOpenPatchyPage();
  const line = status === null ? null : buildingLine(status);
  if (line === null) return null;
  return (
    <SettingsRow
      title={gt`Building`}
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

/**
 * How long a finished chat stays in Recent: the base's own window (`sidebarAutoSettleAfterDays`,
 * Settings › Threads), read and written through the same scoped settings as the base's row, so the
 * two always agree. A window set there that isn't one of these choices shows as its own.
 */
function PatchyRecentRow() {
  const days = useScopedSettings((settings) => settings.sidebarAutoSettleAfterDays);
  const updateSettings = useUpdateScopedSettings();
  const choices = recentWindowChoices(days);
  const title = "Finished chats leave Recent";
  return (
    <SettingsRow
      serverScoped
      settingKeys={["sidebarAutoSettleAfterDays"]}
      title={title}
      control={
        <Select
          value={choiceKey(days)}
          onValueChange={(key) => {
            const choice = choiceFromKey(choices, key ?? undefined);
            if (choice !== undefined) updateSettings({ sidebarAutoSettleAfterDays: choice.value });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={title}>
            <SelectValue>{choiceFromKey(choices, choiceKey(days))?.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {choices.map((choice) => (
              <SelectItem
                hideIndicator
                key={choiceKey(choice.value)}
                value={choiceKey(choice.value)}
              >
                {choice.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

function WorkComputerRow() {
  const gt = useGT();
  const computers = useComputerChoices();
  const selected = useWorkComputer();
  const primary = usePrimaryEnvironmentId();
  const current = computers.find((c) => c.environmentId === selected);
  if (computers.length < 2 && current) return null;
  const title = gt`New chats and patches run on`;
  return (
    <SettingsRow
      title={title}
      control={
        <Select
          value={current?.environmentId ?? null}
          onValueChange={(id) => {
            const chosen = computers.find((c) => c.environmentId === id);
            if (chosen)
              void updateClientSettings({
                patchyWorkComputer: chosen.environmentId === primary ? null : chosen.environmentId,
              });
          }}
        >
          <SelectTrigger size="sm" className="w-full sm:w-40" aria-label={title}>
            <SelectValue placeholder={gt`Choose a computer`}>{current?.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {computers.map((c) => (
              <SelectItem key={c.environmentId} value={c.environmentId}>
                {c.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function PatchyDeveloperModeSection() {
  const gt = useGT();
  const developerMode = useDeveloperMode();
  const primary = usePrimaryEnvironmentId();
  const environments = useEnvironmentIdentities();
  return (
    <SettingsSection id="patchy" title="Patchy">
      {environments.map(({ environmentId }) =>
        environmentId === primary ? (
          <Fragment key={environmentId}>
            <PatchyAccountRow />
            <PatchyBuildingRow />
          </Fragment>
        ) : (
          <PatchyRemoteAccount allowSignOut key={environmentId} environmentId={environmentId} />
        ),
      )}
      <WorkComputerRow />
      <PatchyRecentRow />
      <SettingsRow
        title={gt`Developer mode`}
        description={gt`Show projects, branches, worktrees, terminals, pull requests and the code settings.`}
        control={
          <Switch
            checked={developerMode}
            onCheckedChange={(checked) =>
              void updateClientSettings({ patchyDeveloperMode: checked })
            }
            aria-label={gt`Developer mode`}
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

/**
 * Outside developer mode, drops the code, source control, worktree and diff pages from the nav, and
 * hides the heading of the base's Connections group (environments and sharing): there, Connections
 * is the MCP servers page (PatchyConnections.tsx).
 */
export function patchySettingsNavGroups<
  Group extends {
    readonly heading: string;
    readonly headingHidden?: true;
    readonly paths: ReadonlyArray<string>;
  },
>(groups: ReadonlyArray<Group>, developerMode: boolean): ReadonlyArray<Group> {
  if (developerMode) return groups;
  return groups
    .map((group) => ({
      ...group,
      ...(group.paths.includes("/settings/connections")
        ? { heading: m(msg("Environments and sharing")), headingHidden: true as const }
        : {}),
      paths: group.paths.filter((path) => !DEVELOPER_SETTINGS_PATHS.has(path)),
    }))
    .filter((group) => group.paths.length > 0);
}
