import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@patchy-desktop/client-runtime/state/runtime";
import {
  connectionToolChoices,
  PATCHY_MCP_SERVER_NAME,
  WS_METHODS,
  type ConnectionTool,
  type EnvironmentId,
  type McpGatewayServer,
  type McpGatewayServerInput,
} from "@patchy-desktop/contracts";
import {
  ChevronRightIcon,
  EllipsisIcon,
  LogOutIcon,
  PencilIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { McpServerIcon } from "~/components/McpServerIcon";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { T, useGT } from "gt-react";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useDeveloperMode } from "./patchyState";

const catalog = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:patchy:connection-tools",
  tag: WS_METHODS.listConnectionTools,
  staleTimeMs: 0,
  idleTtlMs: 0,
});
const setTool = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:patchy:set-connection-tool",
  tag: WS_METHODS.setConnectionTool,
});

interface Connection {
  environmentId: EnvironmentId;
  server: McpGatewayServer;
  input: McpGatewayServerInput;
}

export function useConnectionTools(connection: Connection, editable: boolean) {
  const gt = useGT();
  const { environmentId, server, input } = connection;
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const [open, setOpen] = useState<"menu" | "signed-in" | null>(null);
  const off = (settings && connectionToolChoices(settings, input)) ?? [];
  const available = server.signIn === "signed-in" && server.unavailable === undefined;
  const canChoose = editable && server.name.toLowerCase() !== PATCHY_MCP_SERVER_NAME;
  const show = () => setOpen("menu");
  const count = off.length;
  return {
    active: canChoose && (available || off.length > 0),
    choose: show,
    afterSignIn: canChoose
      ? { children: gt`Choose tools`, onClick: () => setOpen("signed-in") }
      : undefined,
    countLabel:
      count === 0
        ? undefined
        : server.unavailable === "labs-off"
          ? gt`Needs relay`
          : count === 1
            ? gt`1 tool off`
            : gt`${{ count }} tools off`,
    dialog:
      canChoose && open ? (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next) setOpen(null);
          }}
        >
          <ToolsDialog {...connection} off={off} available={available || open === "signed-in"} />
        </Dialog>
      ) : null,
  };
}

export function ConnectionMenu({
  name,
  countLabel,
  choose,
  edit,
  remove,
  leave,
}: {
  name: string;
  countLabel: string | undefined;
  choose: () => void;
  edit: (() => void) | undefined;
  remove: () => void;
  leave: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <>
      {countLabel && (
        <Button variant="outline" size="compact" onClick={choose}>
          {countLabel} <ChevronRightIcon aria-hidden className="size-3" />
        </Button>
      )}
      <Menu>
        <MenuTrigger
          render={
            <Button variant="ghost" size="icon-sm" aria-label={gt`Options for ${{ name }}`} />
          }
        >
          <EllipsisIcon aria-hidden />
        </MenuTrigger>
        <MenuPopup align="end" className="min-w-44">
          <MenuItem onClick={choose}>
            <SlidersHorizontalIcon /> <T>Tools</T>
          </MenuItem>
          {edit && (
            <MenuItem onClick={edit}>
              <PencilIcon /> <T>Edit connection</T>
            </MenuItem>
          )}
          {leave && (
            <MenuItem onClick={leave}>
              <LogOutIcon /> <T>Sign out</T>
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem variant="destructive" onClick={remove}>
            <Trash2Icon /> <T>Remove</T>
          </MenuItem>
        </MenuPopup>
      </Menu>
    </>
  );
}

function previousNames(key: string) {
  try {
    const saved = localStorage.getItem(key);
    if (saved !== null) {
      const names: unknown = JSON.parse(saved);
      if (Array.isArray(names) && names.every((name) => typeof name === "string"))
        return new Set(names);
    }
  } catch {
    /* The New hint is optional. */
  }
  return null;
}

function displayName(tool: ConnectionTool) {
  const title = tool.title?.trim();
  if (title) return title;
  const words = tool.name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function ToolsDialog({
  environmentId,
  server,
  input,
  off,
  available,
}: Connection & { off: readonly string[]; available: boolean }) {
  const gt = useGT();
  const query = useEnvironmentQuery(available ? catalog({ environmentId, input }) : null);
  const change = useAtomCommand(setTool, { reportFailure: false });
  const [search, setSearch] = useState("");
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map());
  const developer = useDeveloperMode();
  const key = JSON.stringify(["patchy.tools", environmentId, input.projectId, input.server]);
  const [seen] = useState(() => previousNames(key));
  const [initialOff] = useState(() => new Set(off));
  const tools = query.data;
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- remember only a successfully loaded catalog for the next visit on this device
  useEffect(() => {
    if (!tools) return;
    try {
      localStorage.setItem(key, JSON.stringify(tools.map((t) => t.name)));
    } catch {
      /* Private window. */
    }
  }, [key, tools]);

  const toggle = async (tool: string, enabled: boolean) => {
    setPending((previous) => new Map(previous).set(tool, enabled));
    const result = await change({ environmentId, input: { ...input, tool, enabled } });
    if (result._tag === "Failure")
      toastManager.add({
        type: "error",
        title: gt`Couldn’t change ${{ tool }} for ${{ server: server.name }}`,
      });
    setPending((previous) => {
      const next = new Map(previous);
      next.delete(tool);
      return next;
    });
  };

  const disabled = new Set(off);
  for (const [name, on] of pending) {
    if (on) disabled.delete(name);
    else disabled.add(name);
  }
  const offered = new Map(tools?.map((tool) => [tool.name, tool]));
  // A removed tool may reappear later. Keep its saved switch accessible even without discovery.
  const entries = new Map(offered);
  for (const name of [...initialOff, ...off]) if (!entries.has(name)) entries.set(name, { name });
  const fresh = (name: string) => seen !== null && offered.has(name) && !seen.has(name);
  const priority = (name: string) => (initialOff.has(name) ? 0 : fresh(name) ? 1 : 2);
  const needle = search.trim().toLowerCase();
  const rows: ConnectionTool[] = [...entries.values()];
  const matches = rows
    .filter((tool) =>
      [tool.name, displayName(tool), tool.description].some((word) =>
        word?.toLowerCase().includes(needle),
      ),
    )
    .sort((a, b) => priority(a.name) - priority(b.name));
  const loading = available && !tools && !query.error;
  const title = server.name.charAt(0).toUpperCase() + server.name.slice(1);
  return (
    <DialogPopup
      className="flex max-w-[31rem] flex-col overflow-hidden"
      bottomStickOnMobile={false}
    >
      <DialogHeader>
        <DialogTitle>
          <span className="flex items-center gap-2 pe-6">
            <McpServerIcon icon={server.icon} className="size-5" />
            {gt`${{ title }} tools`}
          </span>
        </DialogTitle>
        <DialogDescription>
          <T>Changes apply immediately to every agent using this connection.</T>
        </DialogDescription>
        <InputGroup className="mt-1">
          <InputGroupAddon>
            <SearchIcon aria-hidden />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={gt`Search tools`}
            placeholder={gt`Search tools`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </InputGroup>
      </DialogHeader>
      <div className="h-[min(24rem,55dvh)] min-h-0 overflow-y-auto overscroll-contain border-y">
        {!available && (
          <p className="p-5 text-sm text-muted-foreground">
            {server.unavailable === "labs-off"
              ? gt`This connection is paused. Turn on the MCP gateway in Labs or enable all tools.`
              : server.unavailable
                ? gt`Turn on this connection to see all tools.`
                : gt`Sign in to see all tools.`}{" "}
            {!server.unavailable && <T>You can still turn these back on.</T>}
          </p>
        )}
        {query.error && (
          <div className="flex items-center justify-between gap-2 p-5 text-sm" role="alert">
            <T>Couldn’t load tools. Your settings are unchanged.</T>
            <Button size="sm" variant="outline" onClick={() => query.refresh()}>
              <T>Try again</T>
            </Button>
          </div>
        )}
        {loading && (
          <p role="status" className="p-5 text-sm text-muted-foreground">
            <T>Loading tools…</T>
          </p>
        )}
        {!matches.length && (tools || (needle && !loading)) && (
          <p className="p-5 text-center text-sm text-muted-foreground">
            {needle ? gt`No matching tools` : gt`No tools available`}
          </p>
        )}
        {matches.map((tool) => {
          const { name, description } = tool;
          const label = displayName(tool);
          const showName =
            developer ||
            (needle &&
              name.toLowerCase().includes(needle) &&
              !label.toLowerCase().includes(needle));
          return (
            <label
              key={name}
              className="flex min-h-12 cursor-pointer items-center gap-3 border-b border-border/60 px-6 py-2 last:border-b-0 hover:bg-muted/40"
            >
              <SharedTooltipTrigger
                render={<span className="min-w-0 flex-1" />}
                label={[name, description].filter(Boolean).join(" · ")}
              >
                <span className="flex items-center gap-2 text-sm font-medium wrap-anywhere">
                  {label}
                  {fresh(name) && (
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-2xs text-primary">
                      <T>New</T>
                    </span>
                  )}
                </span>
                {showName && (
                  <span className="block truncate font-mono text-xs text-muted-foreground">
                    {name}
                  </span>
                )}
                {(description || (!offered.has(name) && (tools || !showName))) && (
                  <span className="block truncate text-xs text-muted-foreground">
                    {description || (tools ? gt`No longer listed` : name)}
                  </span>
                )}
              </SharedTooltipTrigger>
              <Switch
                aria-label={label}
                checked={!disabled.has(name)}
                disabled={pending.has(name)}
                onCheckedChange={(on) => void toggle(name, on)}
              />
            </label>
          );
        })}
      </div>
      <DialogFooter
        variant="bare"
        className="flex-row items-center justify-between sm:justify-between"
      >
        <span className="text-xs text-muted-foreground" aria-live="polite">
          {tools &&
            (disabled.size
              ? gt`${{ offCount: disabled.size }} of ${{ total: entries.size }} off · `
              : gt`All ${{ total: entries.size }} on · `)}
          <T>New tools start on.</T>
        </span>
        <DialogClose render={<Button size="sm" />}>
          <T>Done</T>
        </DialogClose>
      </DialogFooter>
    </DialogPopup>
  );
}
