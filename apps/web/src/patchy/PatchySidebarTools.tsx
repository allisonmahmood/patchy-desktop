// Keep the connected patch panel up to date. When disconnected, show sign-in and recovery here.
import { T, useGT } from "gt-react";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import { useLocation } from "@tanstack/react-router";
import { LayoutGridIcon, LogInIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { Button } from "~/components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "~/components/ui/sidebar";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useVisibleThreadShells } from "~/state/entities";

import { useOpenPatchyPage } from "./openPatchyPage";
import { usePatchIconAction } from "./PatchIconAction";
import { PatchyPatchPanel } from "./PatchyPatchPanel";
import { usePatchyWindow } from "./patchySignIn";
import {
  actionLabel,
  type PatchyAction,
  patchyLine,
  signOutUnfinished,
} from "./patchySignIn.logic";
import {
  notePatchyList,
  refreshPatchyPatches,
  usePatchyPatches,
  usePatchySeen,
  usePatchyStatus,
  useToolComputer,
} from "./patchyState";
import { runPatchyAction } from "./PatchyWelcomeSection";

/** One quiet line under the section, with its way out (and a second one) when it has them. */
function StateLine(props: {
  readonly text: string;
  readonly action: PatchyAction | null;
  readonly secondary?: PatchyAction | undefined;
  readonly onAction: (action: PatchyAction) => void;
}) {
  const actions = [
    ...(props.action === null ? [] : [props.action]),
    ...(props.secondary === undefined ? [] : [props.secondary]),
  ];
  return (
    <div className="flex items-center gap-2 px-(--sidebar-row-content-inset) py-1">
      <p className="min-w-0 flex-1 text-2xs text-sidebar-muted-foreground">{props.text}</p>
      {actions.map((action) => (
        <Button key={action} size="xs" variant="ghost" onClick={() => props.onAction(action)}>
          {actionLabel[action]}
        </Button>
      ))}
    </div>
  );
}

export function SectionLabel(props: {
  readonly children: React.ReactNode;
  readonly action?: React.ReactNode;
}) {
  return (
    <div className="flex h-7 items-center justify-between px-(--sidebar-row-content-inset) pt-1">
      <span className="font-mono text-2xs font-semibold tracking-wider text-sidebar-muted-foreground uppercase">
        {props.children}
      </span>
      {props.action}
    </div>
  );
}

/** Refreshes the list when the window regains focus and when an agent turn settles. */
function useRefreshPatchesOnActivity(computer: EnvironmentId | null, refresh: () => void) {
  const working = useVisibleThreadShells().filter(
    (shell) => shell.environmentId === computer && isThreadWorking(shell),
  ).length;
  const previousWorking = useRef(working);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- a settled turn may have published a patch on the server
  useEffect(() => {
    if (working < previousWorking.current) refresh();
    previousWorking.current = working;
  }, [working, refresh]);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- the window's focus is outside React
  useEffect(() => {
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);
}

export function PatchySidebarTools() {
  const gt = useGT();
  const computer = useToolComputer();
  const local = computer === usePrimaryEnvironmentId();
  const status = usePatchyStatus(computer);
  const patchesQuery = usePatchyPatches(computer);
  const openPage = useOpenPatchyPage();
  const iconAction = usePatchIconAction(computer, openPage);
  // The address open full-window, if any.
  const openUrl = useLocation({
    select: (location) =>
      location.pathname === "/patchy" ? (location.search as { url?: string }).url : undefined,
  });
  const unopened = usePatchySeen((state) => state.unopened);
  const patchyWindow = usePatchyWindow(status?.person ?? null);
  const patchList = patchesQuery.data;
  useRefreshPatchesOnActivity(computer, patchesQuery.refresh);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- records the list in local storage for the new dots
  useEffect(() => {
    if (patchList && patchList.error === null) notePatchyList(patchList.patches);
  }, [patchList]);
  if (status === null) return null;
  const line = patchyLine(status, local ? patchyWindow : null);
  // Patchy's pages open full-window from here: a sign-in's consent page, or the window's sign-in.
  const act = (action: PatchyAction) =>
    void runPatchyAction(action, "page").then((url) => {
      if (url !== null) openPage(url);
    });

  if (!status.connected) {
    const start: PatchyAction | null =
      status.state === "unavailable" ? null : status.state === "ended" ? "reconnect" : "signIn";
    return (
      <SidebarGroup className="shrink-0" data-patchy-tools="signed-out">
        <SectionLabel>
          <T>Tools</T>
        </SectionLabel>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              className="h-9"
              // A sign-out under way or unfinished goes first: a new sign-in never starts over it.
              disabled={
                start === null || status.signingIn || signOutUnfinished(status, patchyWindow)
              }
              onClick={() => (start === null ? undefined : act(start))}
            >
              <LogInIcon />
              <span>{start === "reconnect" ? gt`Reconnect to Patchy` : gt`Sign in to Patchy`}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
          {/* Signed in to Patchy without a connection (consent refused, say): Home still opens,
              with any step Patchy has left (terms, joining a company). */}
          {(patchyWindow.signIn === "signedIn" || patchyWindow.signIn === "pending") &&
          status.homeUrl ? (
            <SidebarMenuItem>
              <SidebarMenuButton
                className="h-9"
                isActive={openUrl === status.homeUrl}
                onClick={() => openPage(status.homeUrl!)}
              >
                <LayoutGridIcon />
                <span>
                  <T>All patches</T>
                </span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ) : null}
        </SidebarMenu>
        {!line.signedOut ? (
          <StateLine
            text={line.text}
            action={
              line.action === "retrySignOut" ||
              line.action === "retryWindowLogout" ||
              line.action === "retryWindowCheck" ||
              line.action === "openBrowserAgain"
                ? line.action
                : null
            }
            secondary={line.secondary}
            onAction={act}
          />
        ) : null}
      </SidebarGroup>
    );
  }

  const account = JSON.stringify([
    computer,
    status.instanceUrl,
    status.company,
    status.email ?? status.person,
  ]);
  return (
    <PatchyPatchPanel
      key={account}
      account={account}
      patches={patchList?.patches ?? []}
      unopened={unopened}
      openUrl={openUrl}
      homeUrl={status.homeUrl}
      onOpen={openPage}
      onRefresh={() => void refreshPatchyPatches(computer)}
      iconAction={iconAction}
    >
      {local && !line.ok && patchyWindow.signIn !== "checking" ? (
        <StateLine
          text={line.text}
          action={line.action}
          secondary={line.secondary}
          onAction={act}
        />
      ) : patchList?.error ? (
        <StateLine text={patchList.error} action={null} onAction={act} />
      ) : null}
    </PatchyPatchPanel>
  );
}
