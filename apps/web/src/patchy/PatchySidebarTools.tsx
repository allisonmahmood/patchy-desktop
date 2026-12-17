// Patchy prototype: the company's tools in the sidebar (tier 2 under Tools, the rest under Pages, All
// patches), each opening full-window, refreshed on activity and on every connection change. Not
// connected, it is one Sign in (or Reconnect) row; anything else to know is one line under it
// (patchySignIn.logic.ts). Rows match Recent's, so the sidebar reads as one list.
import { T, useGT } from "gt-react";
import type { EnvironmentId, PatchyPatch } from "@patchy-desktop/contracts";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import { useLocation } from "@tanstack/react-router";
import { ChevronRightIcon, LayoutGridIcon, LogInIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { useVisibleThreadShells } from "~/state/entities";

import { useOpenPatchyPage } from "./openPatchyPage";
import { usePatchIconAction } from "./PatchIconAction";
import { PatchMark } from "./PatchyMark";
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

function PatchRow(props: {
  readonly patch: PatchyPatch;
  readonly isNew: boolean;
  readonly isOpen: boolean;
  readonly onOpen: (url: string) => void;
  readonly iconAction: ReturnType<typeof usePatchIconAction>;
}) {
  const gt = useGT();
  const edit = props.iconAction(props.patch, "sidebar");
  return (
    <SidebarMenuItem className="group/patch" onContextMenu={edit?.onContextMenu}>
      <SidebarMenuButton
        className="h-9"
        isActive={props.isOpen}
        title={props.patch.description || props.patch.title}
        onClick={() => props.onOpen(props.patch.address)}
      >
        <PatchMark patch={props.patch} size={20} />
        <span className={cn("flex min-w-0 flex-1 items-center gap-2", edit && "me-6")}>
          <span className="min-w-0 flex-1 truncate text-sidebar-foreground">
            {props.patch.title}
          </span>
          {props.isNew ? (
            <span aria-label={gt`New`} className="me-1 size-1.5 shrink-0 rounded-full bg-primary" />
          ) : null}
        </span>
      </SidebarMenuButton>
      {edit?.button}
    </SidebarMenuItem>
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
  const [pagesOpen, setPagesOpen] = useState(false);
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
      <SidebarGroup className="shrink-0" data-patchy-tools="">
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

  const patches = patchList?.patches ?? [];
  const tools = patches.filter((patch) => patch.tier >= 2);
  const pages = patches.filter((patch) => patch.tier < 2);
  return (
    <SidebarGroup className="max-h-[45%] shrink-0 overflow-y-auto" data-patchy-tools="">
      <SectionLabel
        action={
          <Button
            size="icon-micro"
            variant="ghost"
            aria-label={gt`Refresh tools`}
            onClick={() => void refreshPatchyPatches(computer)}
          >
            <RotateCwIcon />
          </Button>
        }
      >
        <T>Tools</T>
      </SectionLabel>
      <SidebarMenu>
        {tools.map((patch) => (
          <PatchRow
            key={patch.id}
            patch={patch}
            isNew={unopened.has(patch.id)}
            isOpen={openUrl === patch.address}
            onOpen={openPage}
            iconAction={iconAction}
          />
        ))}
        {status.homeUrl ? (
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
        {pages.length > 0 ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              className="h-9"
              aria-expanded={pagesOpen}
              onClick={() => setPagesOpen((open) => !open)}
            >
              <ChevronRightIcon className={cn("transition-transform", pagesOpen && "rotate-90")} />
              <span>
                <T>Pages</T>
              </span>
              {pages.some((patch) => unopened.has(patch.id)) && !pagesOpen ? (
                <span
                  aria-label={gt`New`}
                  className="ms-auto me-1 size-1.5 rounded-full bg-primary"
                />
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
        {pagesOpen
          ? pages.map((patch) => (
              <PatchRow
                key={patch.id}
                patch={patch}
                isNew={unopened.has(patch.id)}
                isOpen={openUrl === patch.address}
                onOpen={openPage}
                iconAction={iconAction}
              />
            ))
          : null}
      </SidebarMenu>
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
    </SidebarGroup>
  );
}
