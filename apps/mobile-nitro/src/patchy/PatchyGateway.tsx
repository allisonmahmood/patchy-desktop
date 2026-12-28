// One computer's gateway, controlled from here: its connections, their tools, the programs it let in
// and what waits for approval. The gateway and its sign-ins stay on the computer. The base's Tools page
// lists every computer's at once. Hooks: features/settings/EnvironmentScreen, ToolsServerScreen.
import { useAtomValue } from "@effect/atom-react";
import {
  gatewayOffNote,
  toolAddLock,
  toolCellActions,
  type ToolCell,
  toolCellLock,
  type ToolRow,
  toolRowNote,
  type ToolsEnvironment,
  toolsLoading,
  unreadToolsEnvironments,
} from "@patchy-desktop/client-runtime/tools-matrix";
import { matrixState, matrixStateLabel } from "@patchy-desktop/client-runtime/environment-matrix";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@patchy-desktop/client-runtime/state/runtime";
import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import {
  type ConnectionGrantRow,
  type ConnectionTool,
  connectionToolChoices,
  PATCHY_MCP_SERVER_NAME,
} from "@patchy-desktop/contracts/patchy";
import { isManagedSettingPath } from "@patchy-desktop/contracts/managedPolicy";
import { WS_METHODS } from "@patchy-desktop/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { ActionRow, SETTINGS_SECTION_GAP, ToggleRow } from "../features/settings/controls.tsx";
import { MatrixListRow } from "../features/settings/EnvironmentMatrix.tsx";
import {
  mcpServerEditorAtom,
  startMcpServerEditor,
  updateMcpServerDraft,
} from "../features/settings/mcpServerEditor.ts";
import { useTools } from "../features/settings/tools.ts";
import { UnreadToolsSection, useAddedServerSignIn } from "../features/settings/ToolsScreen.tsx";
import { openMcpSignInSheet } from "../features/thread/McpSignInSheet.tsx";
import { useMessages } from "../i18n/messages.ts";
import type { SettingsRoutes } from "../routes.ts";
import { appAtomRegistry } from "../state/registry.ts";
import { serverEnvironment } from "../state/server.ts";
import { GroupedSection } from "../ui/Grouped.tsx";
import { McpServerIcon } from "../ui/McpServerIcon.tsx";
import { ProposalCard } from "./cards.tsx";
import { useDeveloperMode } from "./developerMode.ts";
import { reportFailure } from "./parts.tsx";
import { changedAtom, waitingProposalsAtom } from "./state.ts";

const quiet = { reportFailure: false, reportDefect: false } as const;

/** The gateway on its computer's page. Nothing while the computer doesn't answer: the page says so. */
export function ComputerGateway({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const developerMode = useDeveloperMode();
  const { environments, rows } = useTools(false, environmentId);
  const requests = useAtomValue(waitingProposalsAtom).filter(
    (proposal) =>
      proposal.environmentId === environmentId && proposal.card.kind === "connection-access",
  );
  const open = (serverKey: string, everywhere = false) =>
    navigation.push("ToolsServer", { serverKey, environmentId, everywhere });
  const onAdded = useAddedServerSignIn(environments, open);
  const [environment] = environments;
  if (environment === undefined || !environment.online) return null;

  const added = rows.filter((row) => row.added.has(environmentId));
  const found = rows.filter((row) => !row.added.has(environmentId));
  // Until its settings arrive, what this device may do there isn't known.
  const lock = environment.settings === null ? null : toolAddLock(environment, false);
  const footer = [lock, gatewayOffNote([environment])].flatMap((line) =>
    line === null ? [] : [m(line)],
  );
  const add = () => {
    startMcpServerEditor({ mode: { kind: "add" }, environmentIds: [environmentId], onAdded });
    const editor = appAtomRegistry.get(mcpServerEditorAtom);
    // Most connections are an address. Developer mode keeps the base's form as it is.
    if (editor !== null && !developerMode) {
      updateMcpServerDraft(editor.id, () => ({ kind: "http" }));
    }
    navigation.navigate("McpServer");
  };
  return (
    <>
      {requests.map((proposal) => (
        <ProposalCard key={proposal.id} proposal={proposal} />
      ))}
      {unreadToolsEnvironments(environments).length === 0 ? null : (
        <UnreadToolsSection environments={environments} />
      )}
      <GroupedSection
        title={m(msg("Connections"))}
        separated
        {...(footer.length === 0 ? {} : { footer: footer.join("\n") })}
      >
        {added.map((row) => (
          <ConnectionRow key={row.key} row={row} environment={environment} onOpen={open} />
        ))}
        {added.length > 0 || !toolsLoading(environments) ? null : (
          <MatrixListRow key="loading" dimmed title={m(msg("Checking…"))} />
        )}
        <ActionRow
          key="add"
          icon="plus"
          title={m(msg("Add connection"))}
          disabled={lock !== null || environment.settings === null}
          onPress={add}
        />
      </GroupedSection>
      {found.length === 0 ? null : (
        <GroupedSection title={m(msg("Found in your agents"))} separated>
          {found.map((row) => (
            <ConnectionRow key={row.key} row={row} environment={environment} onOpen={open} />
          ))}
        </GroupedSection>
      )}
      <ProgramsWithAccess environment={environment} />
    </>
  );
}

/** Opens the connection's page. One that waits for a sign-in starts it from here. */
function ConnectionRow(props: {
  readonly row: ToolRow;
  readonly environment: ToolsEnvironment;
  readonly onOpen: (serverKey: string) => void;
}) {
  const m = useMessages();
  const { row, environment } = props;
  const { environmentId, settings } = environment;
  const state = matrixState(row, environment);
  // A project can have several folders here, each with its own. Its page tells them apart.
  const cell = row.cells.length === 1 ? row.cells[0] : undefined;
  const input = cell === undefined ? null : connectionInput(row, cell);
  const signIn = cell !== undefined && toolCellActions(row, cell, false).primary === "sign-in";
  const off =
    (settings === null || input === null ? undefined : connectionToolChoices(settings, input))
      ?.length ?? 0;
  const note = toolRowNote(row, [environment]);
  const shared = {
    leading: <McpServerIcon icon={row.icon} command={row.command} />,
    title: row.detail === undefined ? row.name : `${row.name} · ${row.detail}`,
  };
  if (signIn && input !== null) {
    return (
      <MatrixListRow
        {...shared}
        action={m(msg("Sign in"))}
        onPress={() => openMcpSignInSheet({ environmentId, target: { gateway: true, ...input } })}
        menu={{
          items: [{ id: "details", title: m(msg("Details")), group: "", on: false }],
          onSelect: () => props.onOpen(row.key),
        }}
      />
    );
  }
  return (
    <MatrixListRow
      {...shared}
      note={note}
      {...(note !== null
        ? {}
        : {
            value:
              state.kind === "on" && off > 0
                ? m(
                    msg`${plural(
                      { count: off },
                      {
                        one: part`${{ count: off }} tool off`,
                        other: part`${{ count: off }} tools off`,
                      },
                    )}`,
                  )
                : m(matrixStateLabel(state)),
          })}
      chevron
      onPress={() => props.onOpen(row.key)}
    />
  );
}

const toolsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:connection-tools",
  tag: WS_METHODS.listConnectionTools,
  staleTimeMs: 0,
  idleTtlMs: 0,
  // Another address or sign-in can offer other tools.
  refreshTrigger: ({ environmentId }) =>
    Atom.make((get) => get(serverEnvironment.mcpGatewayServers({ environmentId, input: {} }))),
});
const setTool = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:set-connection-tool",
  tag: WS_METHODS.setConnectionTool,
});

const NO_TOOLS = Atom.make(AsyncResult.initial<ReadonlyArray<ConnectionTool>>());

const connectionInput = (row: ToolRow, { project }: ToolCell) => ({
  server: row.name,
  ...(project === undefined ? {} : { projectId: project.id }),
});

function toolTitle(tool: ConnectionTool): string {
  const title = tool.title?.trim();
  if (title) return title;
  const words = tool.name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Whether the connection has tools and programs this device may see. A command has neither. */
const usesTools = (row: ToolRow, cell: ToolCell) =>
  cell.config?.transport.type === "http" &&
  cell.environment.canManage &&
  row.name.toLowerCase() !== PATCHY_MCP_SERVER_NAME;

/** Whether this device may also choose them. Without that, programs can still be let go or renewed. */
const choosesTools = (row: ToolRow, cell: ToolCell, projectSelected: boolean) =>
  toolCellLock(cell, row.name, projectSelected) === null &&
  !isManagedSettingPath(cell.environment.policy, "mcpToolBlocks");

/** A connection's tools and the programs that use it, on its page. */
export function ConnectionDetails(props: {
  readonly row: ToolRow;
  readonly projectSelected: boolean;
}) {
  const { row, projectSelected } = props;
  const [cell] = row.cells;
  return cell === undefined || row.cells.length > 1 || !usesTools(row, cell) ? null : (
    <ConnectionTools row={row} cell={cell} canChoose={choosesTools(row, cell, projectSelected)} />
  );
}

function ConnectionTools({
  row,
  cell,
  canChoose,
}: {
  readonly row: ToolRow;
  readonly cell: ToolCell;
  readonly canChoose: boolean;
}) {
  const m = useMessages();
  const { environment, project } = cell;
  const { environmentId, settings } = environment;
  const input = connectionInput(row, cell);
  // Only a connection the gateway signed in and may use lists its tools. Ones already off keep their
  // switches either way, or nothing here could turn them back on.
  const listing = cell.gateway?.signIn === "signed-in" && cell.gateway.unavailable === undefined;
  const query = toolsQuery({ environmentId, input });
  const result = useAtomValue(listing ? query : NO_TOOLS);
  const tools = AsyncResult.getOrElse(result, () => null);
  const failed = listing && tools === null && result._tag === "Failure" && !result.waiting;
  const checking = listing && tools === null && !failed;
  const [pending, setPending] = useState<ReadonlyMap<string, boolean>>(new Map());
  const saved = (settings === null ? undefined : connectionToolChoices(settings, input)) ?? [];

  const change = async (tool: string, enabled: boolean) => {
    setPending((current) => new Map(current).set(tool, enabled));
    const written = await runAtomCommand(
      appAtomRegistry,
      setTool,
      { environmentId, input: { ...input, tool, enabled } },
      quiet,
    );
    setPending((current) => new Map([...current].filter(([name]) => name !== tool)));
    if (written._tag === "Failure") reportFailure(m(msg("Couldn’t change that tool.")));
  };
  const isOn = (name: string) => pending.get(name) ?? !saved.includes(name);
  const listed: ReadonlyArray<ConnectionTool> = [
    ...(tools ?? []),
    // One the service stopped listing keeps its switch too, since it may come back.
    ...(checking ? [] : [...new Set([...saved, ...pending.keys()])])
      .filter((name) => !tools?.some((tool) => tool.name === name))
      .map((name) => ({ name })),
  ];
  const off = listed.filter((tool) => !isOn(tool.name)).length;
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {!canChoose || (!listing && listed.length === 0) ? null : (
        <GroupedSection
          title={m(msg("Tools"))}
          separated
          {...(tools === null
            ? {}
            : { footer: m(msg`${{ on: listed.length - off }} of ${{ total: listed.length }} on`) })}
        >
          {listed.map((tool) => (
            <ToggleRow
              key={tool.name}
              title={toolTitle(tool)}
              value={isOn(tool.name)}
              disabled={pending.has(tool.name)}
              onChange={(enabled) => void change(tool.name, enabled)}
            />
          ))}
          {failed ? (
            <MatrixListRow
              key="failed"
              title={m(msg("Couldn’t load its tools."))}
              action={m(msg("Try again"))}
              onPress={() => appAtomRegistry.refresh(query)}
            />
          ) : null}
          {checking ? <MatrixListRow key="loading" dimmed title={m(msg("Checking…"))} /> : null}
        </GroupedSection>
      )}
      {project !== undefined ? null : (
        <ProgramsWithAccess
          environment={environment}
          server={row.name}
          offered={new Set(tools?.map((tool) => tool.name))}
        />
      )}
    </View>
  );
}

const grantsQuery = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "nitro:patchy:connection-grants",
  tag: WS_METHODS.listConnectionGrants,
  staleTimeMs: 0,
  idleTtlMs: 0,
  // An approval, a changed connection and a sign-in each change what a program may reach.
  refreshTrigger: ({ environmentId }) =>
    Atom.make((get) => [
      get(changedAtom(environmentId)),
      get(serverEnvironment.settingsValueAtom(environmentId)),
      get(serverEnvironment.mcpGatewayServers({ environmentId, input: {} })),
    ]),
});
const removeGrant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:remove-grant",
  tag: WS_METHODS.removeConnectionGrant,
});
const renewGrant = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "nitro:patchy:renew-grant",
  tag: WS_METHODS.renewConnectionGrant,
});

const GRANT_STATE = {
  active: msg("Active"),
  paused: msg("Paused"),
  "signed-out": msg("Needs sign-in"),
  removed: msg("Connection removed"),
  changed: msg("Needs approval again"),
} as const satisfies Record<ConnectionGrantRow["state"], string>;

/**
 * The programs allowed to use the gateway without an agent. All of them on the computer's page. On a
 * connection's, only its own, where one whose tools changed can be allowed again.
 */
function ProgramsWithAccess(props: {
  readonly environment: ToolsEnvironment;
  readonly server?: string;
  readonly offered?: ReadonlySet<string>;
}) {
  return props.environment.canManage ? <GrantRows {...props} /> : null;
}

function GrantRows({
  environment: { environmentId },
  server,
  offered,
}: Parameters<typeof ProgramsWithAccess>[0]) {
  const m = useMessages();
  const query = grantsQuery({ environmentId, input: {} });
  const grants = AsyncResult.getOrElse(useAtomValue(query), () => null) ?? [];
  const [busy, setBusy] = useState(false);
  const shown = grants.filter((grant) => server === undefined || grant.server === server);
  if (shown.length === 0) return null;
  const act = async (grant: ConnectionGrantRow, action: string) => {
    if (busy) return;
    setBusy(true);
    const result =
      action === "renew" && grant.server !== null && grant.renewal !== null
        ? await runAtomCommand(
            appAtomRegistry,
            renewGrant,
            {
              environmentId,
              input: { id: grant.id, server: grant.server, binding: grant.renewal },
            },
            quiet,
          )
        : await runAtomCommand(
            appAtomRegistry,
            removeGrant,
            { environmentId, input: { id: grant.id } },
            quiet,
          );
    setBusy(false);
    appAtomRegistry.refresh(query);
    if (result._tag === "Failure") {
      reportFailure(m(msg`Couldn’t change access for ${{ program: grant.label }}.`));
    }
  };
  return (
    <GroupedSection title={m(msg("Programs with access"))} separated>
      {shown.map((grant) => {
        const renewable =
          grant.renewal !== null &&
          offered !== undefined &&
          grant.tools.every((tool) => offered.has(tool));
        // Its id covers every connection it was given, so Remove takes all of them.
        const shared = grants.some(
          ({ id, server: other }) => id === grant.id && other !== grant.server,
        );
        return (
          <MatrixListRow
            key={`${grant.id}:${grant.server}`}
            title={grant.label}
            note={{
              tone: "muted",
              text: [
                ...(server === undefined && grant.server !== null ? [grant.server] : []),
                grant.tools.join(", "),
                ...(grant.answers?.length
                  ? [m(msg`Can pass on your answers for ${{ tools: grant.answers.join(", ") }}`)]
                  : []),
              ].join(" · "),
            }}
            value={m(GRANT_STATE[grant.state])}
            disabled={busy}
            menu={{
              items: [
                ...(renewable
                  ? [{ id: "renew", title: m(msg("Allow again")), group: "", on: false }]
                  : []),
                {
                  id: "remove",
                  title: shared ? m(msg("Remove from all connections")) : m(msg("Remove access")),
                  group: "",
                  on: false,
                  destructive: true,
                },
              ],
              onSelect: (action) => void act(grant, action),
            }}
          />
        );
      })}
    </GroupedSection>
  );
}
