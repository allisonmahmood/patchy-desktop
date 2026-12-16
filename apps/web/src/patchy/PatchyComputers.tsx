import { useAtomValue } from "@effect/atom-react";
import { availableScratchWorkspaceRoot } from "@patchy-desktop/client-runtime/operations/projects";
import { AuthOrchestrationOperateScope, type EnvironmentId } from "@patchy-desktop/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { SettingsRow, SettingsSearchTarget } from "~/components/settings/settingsLayout";
import { Button } from "~/components/ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuTrigger,
} from "~/components/ui/menu";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { SidebarInset } from "~/components/ui/sidebar";
import { Switch } from "~/components/ui/switch";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { persistClientSettingsUpdate, useClientSettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import {
  useEnvironment,
  useEnvironmentMachines,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentsWithScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  automaticConnection,
  computerList,
  type ComputerRow,
  initialWorkComputer,
  setupAction,
} from "./computerSetup.logic";
import { PairComputer, useComputerChoices } from "./PatchyComputer";
import { sidebarAssistants } from "./patchyAssistants";
import { usePatchyDirectory } from "./patchyDirectory";
import { useOpenPatchyPage } from "./openPatchyPage";
import { closePatchySignIn, usePatchySignInView } from "./patchySignIn";
import { usePatchyStatus } from "./patchyState";
import { PatchyWelcomeSection, runPatchyAction } from "./PatchyWelcomeSection";

interface Setup {
  readonly onLocal: () => void;
  readonly onDone: () => Promise<boolean>;
}

export function PatchyComputerSetup(props: Setup) {
  const gt = useGT();
  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden"
    >
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <div className="scrollbar-gutter-both grid min-h-0 flex-1 place-items-center overflow-y-auto p-6">
        <div className="flex w-full max-w-[555px] flex-col gap-5">
          <Computers setup={props} />
        </div>
      </div>
    </SidebarInset>
  );
}

export function ComputerSettings() {
  const status = usePatchyStatus();
  return status?.connected ? (
    <SettingsSearchTarget id="computers" className="flex flex-col gap-3 px-4 py-3">
      <Computers />
    </SettingsSearchTarget>
  ) : null;
}

function Computers({ setup }: { readonly setup?: Setup }) {
  const gt = useGT();
  const account = usePatchyDirectory();
  const { directory, state, requests, connect, cancel, refresh } = account;
  const status = usePatchyStatus();
  const openPage = useOpenPatchyPage();
  const signingIn = usePatchySignInView((s) => isElectron && s.view?.where === "inline");
  const showLogin = setup && (!status?.connected || signingIn || state === "signedOut");
  const primary = usePrimaryEnvironmentId();
  const { environments, isReady } = useEnvironments();
  const choices = useComputerChoices();
  const assistants = useAtomValue(sidebarAssistants);
  const canOperate = useEnvironmentsWithScope(environments, AuthOrchestrationOperateScope);
  const fresh = useClientSettings((s) => s.onboardingCompletedAt === null);
  const noPreference = useClientSettings((s) => s.patchyWorkComputer === undefined);
  const local = account.local ?? choices.find((c) => c.environmentId === primary);
  const rows = local ? computerList(showLogin ? null : directory, local, choices, assistants) : [];
  const usable = environments
    .filter(
      (host) =>
        host.environmentId !== primary &&
        canOperate.has(host.environmentId) &&
        availableScratchWorkspaceRoot(host.connection.phase, host.serverConfig) !== null,
    )
    .map((host) => host.environmentId);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setError(null);
    setSaving(true);
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSaving(false);
    }
  };

  // A request belongs to one account and one host. Never restart it on cancel, failure,
  // Strict Mode effect replay, or a refreshed directory.
  const attemptedRef = useRef<string | null>(null);
  const identity = directory && JSON.stringify([directory.companyId, directory.userId]);
  const main = directory?.primary ?? null;
  const automatic =
    setup && !showLogin && fresh && isReady && account.local && state === "ready"
      ? automaticConnection(rows, main)
      : null;
  // oxlint-disable-next-line patchy-desktop/no-unreasoned-state-sync -- initiate the first direct pairing once the directory and saved routes have both arrived
  useEffect(() => {
    if (!automatic || attemptedRef.current === identity) return;
    attemptedRef.current = identity;
    if (!requests.has(automatic)) void connect(automatic).catch(() => undefined);
  }, [automatic, identity, requests, connect, attemptedRef]);

  const chooseWork =
    fresh && noPreference && usable.length > 0 && (!main || !usable.includes(main.environmentId));
  const finish = (action: "create" | "local" | "open", choice?: EnvironmentId) =>
    run(async () => {
      if (!setup) return;
      if (signingIn) await closePatchySignIn();
      if (action === "create") return setup.onLocal();
      if (action === "open" && fresh && noPreference && usable.length) {
        await persistClientSettingsUpdate((current) => {
          const chosen = initialWorkComputer(current, usable, main, choice);
          return chosen ? { ...current, patchyWorkComputer: chosen } : current;
        });
      }
      if (await setup.onDone()) {
        for (const [id, request] of requests) {
          if (request.state !== "failed") cancel(id);
        }
      }
    });
  const ready = state === "ready" && directory !== null;
  const empty = ready && directory.hosts.length === 0 && !directory.primary;
  const hasLocalAssistant = rows.some((row) => row.local && row.names.length > 0);
  const action = setupAction(showLogin ? "signedOut" : state, directory, hasLocalAssistant);
  const waiting = rows.filter((row) => requests.get(row.environmentId)?.state === "pending");
  const message =
    state === "loading"
      ? gt`Looking for your computers…`
      : state === "unsupported"
        ? gt`This version of Patchy doesn't support computer discovery.`
        : state === "offline"
          ? gt`Can't reach Patchy to check your computers.`
          : state === "reconnect"
            ? gt`Sign in again to find your computers.`
            : empty
              ? gt`No computers shared yet.`
              : null;

  return (
    <>
      {setup ? (
        <h1 className="text-2xl font-bold tracking-tight">
          {showLogin ? gt`Welcome to Patchy` : gt`Your computers`}
        </h1>
      ) : (
        <h3 className="pt-4 text-sm font-semibold">
          <T>Your computers</T>
        </h3>
      )}
      {showLogin ? <PatchyWelcomeSection signInOnly /> : null}
      {!showLogin && message ? (
        <div
          className="flex items-center justify-between gap-2 text-sm text-muted-foreground"
          role="status"
        >
          {message}
          {state === "reconnect" ? (
            <Button
              size="xs"
              onClick={() =>
                void runPatchyAction("reconnect", setup ? "inline" : "page").then((url) => {
                  if (!setup && url) openPage(url);
                })
              }
            >
              <T>Sign in</T>
            </Button>
          ) : (
            state !== "loading" && (
              <Button size="xs" variant="outline" onClick={refresh}>
                <T>Try again</T>
              </Button>
            )
          )}
        </div>
      ) : null}
      {!showLogin || rows.length > 1 ? (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {rows.map((row) => (
            <ComputerItem
              key={row.environmentId}
              row={row}
              account={account}
              ready={ready && isReady && account.local !== null}
            />
          ))}
        </ul>
      ) : null}
      {waiting.map((row) => (
        <p key={row.environmentId} role="status" className="text-sm">
          {gt`Approve ${{ computer: local?.label ?? gt`this computer` }} on ${{ host: row.label }}.`}
        </p>
      ))}
      {waiting.length === 0 &&
      rows.some(
        (row) =>
          !row.local &&
          !row.paired &&
          (!row.url || requests.get(row.environmentId)?.state === "failed"),
      ) ? (
        <p className="text-sm text-muted-foreground">
          <T>
            Keep Patchy open on the other computer. Connect both computers to Tailscale and enable
            Tailscale HTTPS in Sharing &amp; access.
          </T>{" "}
          <Button size="xs" variant="link" onClick={refresh}>
            <T>Check again</T>
          </Button>
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive-foreground">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <PairComputer />
        {setup ? (
          <>
            {!hasLocalAssistant || usable.length > 0 ? (
              <Button
                size="sm"
                variant={action === "create" && !showLogin ? "default" : "ghost-muted"}
                disabled={saving}
                onClick={() => void finish(action)}
              >
                {showLogin
                  ? gt`Use without Patchy`
                  : action === "create"
                    ? gt`Create on this computer`
                    : gt`Use locally`}
              </Button>
            ) : null}
            {chooseWork ? (
              <Menu>
                <MenuTrigger disabled={saving} render={<Button />}>
                  <T>Open Today</T>
                  <ChevronDownIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuGroup>
                    <MenuGroupLabel>
                      <T>New chats and patches run on</T>
                    </MenuGroupLabel>
                    {rows
                      .filter((row) => usable.includes(row.environmentId))
                      .map((row) => (
                        <MenuItem
                          key={row.environmentId}
                          onClick={() => void finish("open", row.environmentId)}
                        >
                          {row.label}
                        </MenuItem>
                      ))}
                  </MenuGroup>
                </MenuPopup>
              </Menu>
            ) : usable.length || hasLocalAssistant ? (
              <Button disabled={saving} onClick={() => void finish("open")}>
                <T>Open Today</T>
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {!setup && ready ? <Sharing account={account} rows={rows} saving={saving} run={run} /> : null}
    </>
  );
}

function ComputerItem({
  row,
  account,
  ready,
}: {
  readonly row: ComputerRow;
  readonly account: ReturnType<typeof usePatchyDirectory>;
  readonly ready: boolean;
}) {
  const gt = useGT();
  const { environmentId: id, label } = row;
  const saved = useEnvironment(id);
  const machines = useEnvironmentMachines();
  const retry = useAtomCommand(environmentCatalog.retryNow);
  const enable = useAtomCommand(environmentCatalog.setEnabled);
  const phase = saved?.connection.phase;
  const connected = phase === "connected";
  const request = account.requests.get(id);
  const pending = request?.state === "pending" || request?.state === "connecting";
  const offline = row.paired && !row.local && !connected && !pending;
  const problem = request?.state === "failed" ? request.message : null;
  return (
    <li
      className={cn(
        "flex items-center gap-3 px-4 py-3 text-sm",
        pending && "bg-(--patchy-yellow)/30",
      )}
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={machines.get(id) ?? (row.local ? "laptop" : "server")}
        className="size-5 shrink-0"
      />
      <div className="min-w-0 flex-1">
        <div className="truncate font-semibold">{label}</div>
        {row.names.length ? (
          <div className="text-xs break-words text-muted-foreground">{row.names.join(", ")}</div>
        ) : null}
        {problem ? (
          <p className="mt-1 text-xs break-words text-destructive-foreground" role="alert">
            {problem}
          </p>
        ) : null}
        {offline ? (
          <span className="text-xs text-muted-foreground">
            {phase === "unsupported"
              ? gt`Unsupported`
              : phase === "connecting" || phase === "reconnecting"
                ? gt`Connecting…`
                : gt`Offline`}
          </span>
        ) : null}
      </div>
      {row.local ? (
        <span className="text-xs text-muted-foreground">
          <T>Local</T>
        </span>
      ) : connected ? (
        <span className="text-xs text-success-foreground">
          <T>Connected</T>
        </span>
      ) : pending ? (
        <div className="flex items-center gap-1">
          <span role="status" className="font-mono font-semibold tracking-wider">
            {request.code ?? gt`Connecting…`}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={gt`Cancel connection to ${{ label }}`}
            onClick={() => account.cancel(id)}
          >
            <XIcon />
          </Button>
        </div>
      ) : row.paired ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void (saved?.entry.enabled === false
              ? enable({ environmentId: id, enabled: true })
              : retry(id))
          }
        >
          {saved?.entry.enabled === false ? gt`Turn on` : gt`Reconnect`}
        </Button>
      ) : !row.url ? (
        <span className="text-xs text-muted-foreground">
          <T>Offline</T>
        </span>
      ) : (
        <Button
          size="sm"
          variant="outline"
          disabled={!ready}
          onClick={() => void account.connect(id).catch(() => undefined)}
        >
          {request?.state === "failed" ? gt`Retry` : gt`Connect`}
        </Button>
      )}
    </li>
  );
}

function Sharing({
  account,
  rows,
  saving,
  run,
}: {
  readonly account: ReturnType<typeof usePatchyDirectory>;
  readonly rows: ReturnType<typeof computerList>;
  readonly saving: boolean;
  readonly run: (action: () => Promise<void>) => Promise<void>;
}) {
  const gt = useGT();
  const { local, directory, publish, setPrimary } = account;
  if (!local || !directory) return null;
  const shared = rows.some((row) => row.local && row.published);
  const options = directory.hosts.flatMap((host) =>
    host.assistants.map((a) => ({
      key: JSON.stringify([host.environmentId, a.id]),
      label: `${a.name} · ${rows.find((row) => row.environmentId === host.environmentId)?.label ?? host.label}`,
      ref: { environmentId: host.environmentId, assistantId: a.id },
    })),
  );
  const current = options.find(
    (option) =>
      option.ref.environmentId === directory.primary?.environmentId &&
      option.ref.assistantId === directory.primary.assistantId,
  );
  const title = gt`Main assistant`;
  return (
    <>
      <SettingsRow
        title={gt`Share this computer`}
        description={
          !local.url ? (
            <Link className="underline" to="/settings/access">
              <T>Enable Tailscale HTTPS in Sharing &amp; access to connect.</T>
            </Link>
          ) : shared ? (
            gt`Turning this off hides this computer. Revoke paired devices in Sharing & access.`
          ) : (
            gt`List this computer and its assistants on your Patchy account.`
          )
        }
        control={
          <Switch
            aria-label={gt`Share this computer`}
            checked={shared}
            disabled={saving}
            onCheckedChange={(enabled) => void run(() => publish(enabled))}
          />
        }
      />
      {options.length || directory.primary ? (
        <SettingsRow
          title={title}
          control={
            <Select
              value={current?.key ?? (directory.primary ? "missing" : "")}
              disabled={saving}
              onValueChange={(key) => {
                const option = options.find((candidate) => candidate.key === key);
                if (option || key === "")
                  void run(() => setPrimary(option?.ref ?? null, directory.primary));
              }}
            >
              <SelectTrigger size="sm" className="w-full sm:w-56" aria-label={title}>
                <SelectValue>
                  {current?.label ?? (directory.primary ? gt`Unavailable` : gt`None`)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                <SelectItem value="">
                  <T>None</T>
                </SelectItem>
                {options.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        />
      ) : null}
    </>
  );
}
