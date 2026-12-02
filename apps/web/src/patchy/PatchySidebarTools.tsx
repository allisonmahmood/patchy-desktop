// Patchy prototype: the company's tools in the sidebar. Tier 2 patches under Tools, tier 1 under a
// collapsed Pages, and the portal's Home as "All patches". Clicking one opens it full-window, and
// the one that is open is marked. The list refreshes when an agent turn settles,
// when the window regains focus and on the query's slow interval, so a patch shows up once it is
// published; one that was not in an earlier list carries a dot until it is first opened.
import type { PatchyPatch } from "@patchy-desktop/contracts";
import { isThreadWorking } from "@patchy-desktop/client-runtime/state/thread-inbox";
import { useLocation, useNavigate } from "@tanstack/react-router";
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
import { useVisibleThreadShells } from "~/state/entities";

import { useOpenPatchyPage } from "./openPatchyPage";
import { PatchMark } from "./PatchyMark";
import { notePatchyList, usePatchyPatches, usePatchySeen, usePatchyStatus } from "./patchyState";

export function SectionLabel(props: {
  readonly children: React.ReactNode;
  readonly action?: React.ReactNode;
}) {
  return (
    <div className="flex h-7 items-center justify-between px-[var(--sidebar-row-content-inset)] pt-1">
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
}) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        size="sm"
        isActive={props.isOpen}
        title={props.patch.description || props.patch.title}
        onClick={() => props.onOpen(props.patch.address)}
        className="text-sidebar-foreground"
      >
        <PatchMark name={props.patch.name} />
        <span className="min-w-0 flex-1 truncate">{props.patch.title}</span>
        {props.isNew ? (
          <span aria-label="New" className="me-1 size-1.5 shrink-0 rounded-full bg-primary" />
        ) : null}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Refreshes the list when the window regains focus and when an agent turn settles. */
function useRefreshPatchesOnActivity(refresh: () => void) {
  const working = useVisibleThreadShells().filter(isThreadWorking).length;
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
  const status = usePatchyStatus();
  const patchesQuery = usePatchyPatches();
  const openPage = useOpenPatchyPage();
  const navigate = useNavigate();
  // The address open full-window, if any.
  const openUrl = useLocation({
    select: (location) =>
      location.pathname === "/patchy" ? (location.search as { url?: string }).url : undefined,
  });
  const [pagesOpen, setPagesOpen] = useState(false);
  const unopened = usePatchySeen((state) => state.unopened);
  const patchList = patchesQuery.data;
  useRefreshPatchesOnActivity(patchesQuery.refresh);
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- records the list in local storage for the new dots
  useEffect(() => {
    if (patchList && patchList.error === null) notePatchyList(patchList.patches);
  }, [patchList]);
  if (status === null) return null;

  if (!status.connected) {
    return (
      <SidebarGroup className="shrink-0 border-t border-sidebar-border">
        <SectionLabel>Tools</SectionLabel>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="sm" onClick={() => void navigate({ to: "/welcome" })}>
              <LogInIcon />
              <span>Sign in to Patchy</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarGroup>
    );
  }

  const patches = patchList?.patches ?? [];
  const tools = patches.filter((patch) => patch.tier >= 2);
  const pages = patches.filter((patch) => patch.tier < 2);
  return (
    <SidebarGroup className="max-h-[45%] shrink-0 overflow-y-auto border-t border-sidebar-border">
      <SectionLabel
        action={
          <Button
            size="icon-micro"
            variant="ghost"
            aria-label="Refresh tools"
            onClick={() => patchesQuery.refresh()}
          >
            <RotateCwIcon />
          </Button>
        }
      >
        Tools
      </SectionLabel>
      <SidebarMenu>
        {tools.map((patch) => (
          <PatchRow
            key={patch.id}
            patch={patch}
            isNew={unopened.has(patch.id)}
            isOpen={openUrl === patch.address}
            onOpen={openPage}
          />
        ))}
        {status.homeUrl ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              isActive={openUrl === status.homeUrl}
              onClick={() => openPage(status.homeUrl!)}
            >
              <LayoutGridIcon />
              <span>All patches</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ) : null}
        {pages.length > 0 ? (
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              aria-expanded={pagesOpen}
              onClick={() => setPagesOpen((open) => !open)}
            >
              <ChevronRightIcon className={cn("transition-transform", pagesOpen && "rotate-90")} />
              <span>Pages</span>
              {pages.some((patch) => unopened.has(patch.id)) && !pagesOpen ? (
                <span aria-label="New" className="ms-auto me-1 size-1.5 rounded-full bg-primary" />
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
              />
            ))
          : null}
      </SidebarMenu>
      {patchList?.error ? (
        <p className="px-[var(--sidebar-row-content-inset)] py-1 text-2xs text-sidebar-muted-foreground">
          {patchList.error}
        </p>
      ) : null}
    </SidebarGroup>
  );
}
