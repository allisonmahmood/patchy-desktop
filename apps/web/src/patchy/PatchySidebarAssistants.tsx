// Patchy prototype: the top of the sidebar outside developer mode: Today with a count of what waits,
// the assistants (each opens its conversation; no status tags) with a "+" that asks the first for
// another (askForAnotherAssistant.ts), archived ones under Archived with Restore, and the label over
// Recent (the base's list without assistants' conversations or run threads, patchyAssistants.ts).
import { T, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type Assistant,
} from "@patchy-desktop/contracts";
import { useLocation, useNavigate, useParams } from "@tanstack/react-router";
import { ChevronRightIcon, MonitorCogIcon, PlusIcon, SunIcon } from "lucide-react";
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

import { sidebarRows } from "./computerSetup.logic";
import { usePatchyDirectory } from "./patchyDirectory";
import { useAskForAnotherAssistant } from "./askForAnotherAssistant";
import { useOpenThread } from "./openAssistant";
import {
  restoreAssistant,
  allAssistants,
  sidebarAssistants,
  assistantsQuery,
} from "./patchyAssistants";
import { AssistantMark } from "./PatchyMark";
import { useNeedsYouCount } from "./patchyNeedsYou";
import { SectionLabel } from "./PatchySidebarTools";
import {
  useEnvironmentIdentities,
  useEnvironmentMachines,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "~/components/ui/menu";
import { ComputerHint, useComputerChoices } from "./PatchyComputer";
import { type Hosted, readableComputers } from "./patchyComputers";

function AddAssistant() {
  const gt = useGT();
  const ask = useAskForAnotherAssistant();
  const navigate = useNavigate();
  const machines = useEnvironmentMachines();
  const computers = useComputerChoices();
  const online = useAtomValue(readableComputers);
  const mayCreate = useEnvironmentsWithScope(computers, AuthOrchestrationOperateScope);
  const assistants = useAtomValue(allAssistants);
  const choose = (environmentId: EnvironmentId) => {
    const first = assistants.find(
      (entry) => entry.environmentId === environmentId && entry.isDefault,
    );
    if (first) ask(first);
    else void navigate({ to: "/patchy", search: { computer: environmentId, setup: true } });
  };
  const button = (
    <Button
      size="icon-xs"
      variant="ghost"
      aria-label={gt`New assistant`}
      title={gt`New assistant`}
    />
  );
  if (computers.length === 1) {
    const id = computers[0]!.environmentId;
    return online.includes(id) && mayCreate.has(id) ? (
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={gt`New assistant`}
        title={gt`New assistant`}
        onClick={() => choose(id)}
      >
        <PlusIcon />
      </Button>
    ) : null;
  }
  return (
    <Menu>
      <MenuTrigger render={button}>
        <PlusIcon />
      </MenuTrigger>
      <MenuPopup align="start">
        {computers.map(({ environmentId, label }) => (
          <MenuItem
            key={environmentId}
            disabled={!online.includes(environmentId) || !mayCreate.has(environmentId)}
            onClick={() => choose(environmentId)}
          >
            <EnvironmentMachineIcon kind={machines.get(environmentId) ?? "server"} />
            {label}
            {!online.includes(environmentId) ? (
              <span className="ms-auto text-xs text-muted-foreground">
                <T>Offline</T>
              </span>
            ) : null}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

export function PatchySidebarAssistants() {
  const gt = useGT();
  const navigate = useNavigate();
  const openThread = useOpenThread();
  const assistants = useAtomValue(sidebarAssistants);
  const online = useAtomValue(readableComputers);
  const computers = useEnvironmentIdentities();
  const primary = usePrimaryEnvironmentId();
  const count = useNeedsYouCount();
  const pathname = useLocation({ select: (location) => location.pathname });
  const profile = useLocation({
    select: (location) => (location.pathname === "/patchy" ? location.search : undefined),
  });
  const route = useParams({ strict: false });
  const { directory, state } = usePatchyDirectory();
  const live = sidebarRows(assistants, directory);
  const main = directory?.primary;
  const mainHost = directory?.hosts.find((host) => host.environmentId === main?.environmentId);
  const archived = assistants.filter(
    (assistant) => assistant.archivedAt !== null && online.includes(assistant.environmentId),
  );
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
      {computers.length > 0 || live.length > 0 ? (
        <SectionLabel
          action={
            <div className="flex items-center">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Manage computers`}
                title={gt`Manage computers`}
                onClick={() =>
                  void navigate({
                    to: "/settings/general",
                    hash: state === "signedOut" ? "patchy" : "computers",
                  })
                }
              >
                <MonitorCogIcon />
              </Button>
              <AddAssistant />
            </div>
          }
        >
          <T>Assistants</T>
        </SectionLabel>
      ) : null}
      <SidebarMenu>
        {live.map((assistant) => (
          <SidebarMenuItem key={`${assistant.environmentId}:${assistant.id}`}>
            <SidebarMenuButton
              className="h-9"
              isActive={
                (profile?.assistant === assistant.id &&
                  (profile.computer ?? primary) === assistant.environmentId) ||
                (assistant.threadId !== null &&
                  route.environmentId === assistant.environmentId &&
                  route.threadId === assistant.threadId)
              }
              disabled={assistant.threadId === null || !online.includes(assistant.environmentId)}
              onClick={() => {
                if (assistant.threadId !== null)
                  openThread(assistant.environmentId, assistant.threadId);
              }}
            >
              <AssistantMark
                name={assistant.name}
                id={assistant.id}
                isDefault={
                  main
                    ? main.environmentId === assistant.environmentId &&
                      main.assistantId === assistant.id
                    : assistant.isDefault
                }
              />
              <span className="min-w-0 flex-1 truncate text-sidebar-foreground">
                {assistant.name}
              </span>
              <ComputerHint
                environmentId={assistant.environmentId}
                discovered={
                  mainHost?.environmentId === assistant.environmentId &&
                  assistant.environmentId !== primary
                    ? mainHost.label
                    : undefined
                }
              />
            </SidebarMenuButton>
          </SidebarMenuItem>
        ))}
        {archived.length > 0 ? <ArchivedAssistants archived={archived} /> : null}
      </SidebarMenu>
      <SectionLabel>
        <T>Recent</T>
      </SectionLabel>
    </SidebarGroup>
  );
}

function ArchivedAssistants(props: { readonly archived: ReadonlyArray<Hosted<Assistant>> }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);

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
            <SidebarMenuItem key={`${assistant.environmentId}:${assistant.id}`}>
              <div className="flex h-9 items-center gap-2 ps-2 pe-1 text-sm text-sidebar-muted-foreground">
                <AssistantMark
                  name={assistant.name}
                  id={assistant.id}
                  isDefault={assistant.isDefault}
                />
                <span className="min-w-0 flex-1 truncate">{assistant.name}</span>
                <ComputerHint environmentId={assistant.environmentId} />
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={async () => {
                    const { environmentId } = assistant;
                    const result = await restore({ environmentId, input: { id: assistant.id } });
                    if (result._tag === "Failure") {
                      toastManager.add({
                        type: "error",
                        title: gt`Couldn't restore ${{ assistant: assistant.name }}`,
                      });
                    }
                    appAtomRegistry.refresh(assistantsQuery({ environmentId, input: {} }));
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
