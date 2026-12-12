// Patchy prototype: the top of the sidebar outside developer mode: Today with a count of what waits,
// the assistants (each opens its conversation; no status tags) with a "+" that asks the first for
// another (askForAnotherAssistant.ts), archived ones under Archived with Restore, and the label over
// Recent (the base's list without assistants' conversations or run threads, patchyAssistants.ts).
import { T, useGT } from "gt-react";
import type { Assistant } from "@patchy-desktop/contracts";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { ChevronRightIcon, PlusIcon, SunIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import {
  SidebarGroup,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "~/components/ui/sidebar";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";

import { useAskForAnotherAssistant } from "./askForAnotherAssistant";
import { useOpenOwnThread } from "./openAssistant";
import { restoreAssistant, useAssistants } from "./patchyAssistants";
import { AssistantMark } from "./PatchyMark";
import { useNeedsYouCount } from "./patchyNeedsYou";
import { SectionLabel } from "./PatchySidebarTools";
import { usePrimaryEnvironmentId } from "~/state/environments";

export function PatchySidebarAssistants() {
  const gt = useGT();
  const navigate = useNavigate();
  const openThread = useOpenOwnThread();
  const { assistants, refresh } = useAssistants();
  const count = useNeedsYouCount();
  const askForAnother = useAskForAnotherAssistant();
  const pathname = useLocation({ select: (location) => location.pathname });
  const profileOf = useLocation({
    select: (location) =>
      location.pathname === "/patchy"
        ? (location.search as { assistant?: string }).assistant
        : undefined,
  });
  const routeThreadId = useParams({ strict: false, select: (params) => params.threadId });
  const live = (assistants ?? []).filter((assistant) => assistant.archivedAt === null);
  const archived = (assistants ?? []).filter((assistant) => assistant.archivedAt !== null);

  return (
    <SidebarGroup className="shrink-0">
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton
            className="h-9"
            isActive={pathname === "/"}
            onClick={() => void navigate({ to: "/" })}
          >
            <SunIcon />
            <span className="min-w-0 flex-1 truncate font-semibold text-sidebar-foreground">
              <T>Today</T>
            </span>
            {count > 0 ? <Count value={count} /> : null}
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
      {live.length > 0 || archived.length > 0 ? (
        <SectionLabel
          action={
            askForAnother === null ? null : (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`New assistant`}
                title={gt`New assistant`}
                onClick={askForAnother}
              >
                <PlusIcon />
              </Button>
            )
          }
        >
          <T>Assistants</T>
        </SectionLabel>
      ) : null}
      <SidebarMenu>
        {live.map((assistant) => (
          <SidebarMenuItem key={assistant.id}>
            <SidebarMenuButton
              className="h-9"
              isActive={
                profileOf === assistant.id ||
                (assistant.threadId !== null && routeThreadId === assistant.threadId)
              }
              disabled={assistant.threadId === null}
              onClick={() => {
                if (assistant.threadId !== null) openThread(assistant.threadId);
              }}
            >
              <AssistantMark
                name={assistant.name}
                id={assistant.id}
                isDefault={assistant.isDefault}
              />
              <span className="min-w-0 flex-1 truncate text-sidebar-foreground">
                {assistant.name}
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        {archived.length > 0 ? <ArchivedAssistants archived={archived} onChange={refresh} /> : null}
      </SidebarMenu>
      <SectionLabel>
        <T>Recent</T>
      </SectionLabel>
    </SidebarGroup>
  );
}

function ArchivedAssistants(props: {
  readonly archived: ReadonlyArray<Assistant>;
  readonly onChange: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const environmentId = usePrimaryEnvironmentId();
  const restore = useAtomCommand(restoreAssistant, { reportFailure: false });
  return (
    <>
      <SidebarMenuItem>
        <SidebarMenuButton
          className="h-9"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
        >
          <ChevronRightIcon className={cn("transition-transform", open && "rotate-90")} />
          <span className="min-w-0 flex-1 truncate text-sidebar-muted-foreground">
            <T>Archived</T>
          </span>
          <span className="me-1 text-sidebar-muted-foreground">{props.archived.length}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      {open
        ? props.archived.map((assistant) => (
            <SidebarMenuItem key={assistant.id}>
              <div className="flex h-9 items-center gap-2 ps-2 pe-1 text-sm text-sidebar-muted-foreground">
                <AssistantMark
                  name={assistant.name}
                  id={assistant.id}
                  isDefault={assistant.isDefault}
                />
                <span className="min-w-0 flex-1 truncate">{assistant.name}</span>
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={async () => {
                    if (environmentId === null) return;
                    const result = await restore({ environmentId, input: { id: assistant.id } });
                    if (result._tag === "Failure") {
                      toastManager.add({
                        type: "error",
                        title: gt`Couldn't restore ${{ assistant: assistant.name }}`,
                      });
                    }
                    props.onChange();
                  }}
                >
                  <T>Restore</T>
                </Button>
              </div>
            </SidebarMenuItem>
          ))
        : null}
    </>
  );
}

/** A count of what waits, on the Today row and beside Needs you. */
export function Count(props: { readonly value: number }) {
  return (
    <span className="inline-grid h-5 min-w-5 shrink-0 place-items-center rounded-full bg-foreground px-1.5 text-2xs font-bold text-background">
      {props.value}
    </span>
  );
}
