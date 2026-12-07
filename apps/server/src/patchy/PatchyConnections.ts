// Patchy prototype: the app's own Patchy connection owns the name `patchy`: a person's server called
// that is never imported or saved, and no chat offers a sign-in to one, or to an app server it doesn't
// get. Hooks: ws.ts (imports), serverSettings.ts (saves), ProviderEventIngestor.ts and
// McpSignInNotices.ts (sign-ins); Assistants.ts installs the thread lookup.
import {
  PATCHY_MCP_SERVER_NAME,
  type ServerSettingsPatch,
  ServerSettingsError,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";

/** Whether a server name is the app's own Patchy connection's, however a config spells it. */
export const isOwnPatchyName = (name: string) =>
  name.trim().toLowerCase() === PATCHY_MCP_SERVER_NAME;

/** The servers agents' own configs name, less any called `patchy`: never offered for import. */
export const withoutOwnPatchy = <
  List extends { readonly servers: ReadonlyArray<{ readonly name: string }> },
>(
  list: List,
): List => ({ ...list, servers: list.servers.filter((server) => !isOwnPatchyName(server.name)) });

/** The server names a settings save gives an address: the environment's and each project's own. */
export const serversDefinedBy = (patch: ServerSettingsPatch): ReadonlyArray<string> => [
  ...Object.entries(patch.mcpServers ?? {}).flatMap(([name, config]) =>
    config === null ? [] : [name],
  ),
  ...Object.values(patch.projectSettingsOverrides ?? {}).flatMap((overrides) =>
    Object.entries(overrides?.mcpServers ?? {}).flatMap(([name, entry]) =>
      entry.transport === undefined ? [] : [name],
    ),
  ),
];

/**
 * Refuses a save that would give a server called `patchy` an address. Removing one, or a project's
 * switch for it, stays possible: every way in needs its way out.
 */
export const refuseOwnPatchyServer = (settingsPath: string, names: ReadonlyArray<string>) => {
  const name = names.find(isOwnPatchyName);
  return name === undefined
    ? Effect.void
    : Effect.fail(
        new ServerSettingsError({
          settingsPath,
          operation: "write-managed-setting",
          managedSetting: `The name "${name}"`,
          managedBy: "the app's own Patchy connection",
        }),
      );
};

/** A thread's servers as its next session would get them, and every one the app knows for it. */
export interface ThreadServers {
  readonly resolved: ReadonlyArray<string>;
  readonly configured: ReadonlyArray<string>;
}

/**
 * Whether a conversation may offer a sign-in to this server: never one called `patchy` (the app's
 * own connection never asks, so such a card is a person's own server's), nor one of the app's
 * servers the conversation doesn't get. A server only the agent's own config names stays the agent's
 * to sign in, as the base has it.
 */
export const offersSignIn = (server: string, servers: ThreadServers | undefined) =>
  !isOwnPatchyName(server) &&
  (servers === undefined ||
    servers.resolved.includes(server) ||
    !servers.configured.includes(server));

let lookup: ((threadId: string) => Effect.Effect<ThreadServers | undefined>) | undefined;

/** Installed by the assistants service, which can read threads and settings; undefined clears it. */
export function setThreadServersLookup(next: typeof lookup): void {
  lookup = next;
}

/** `offersSignIn` for a thread, read now; a thread that can't be read keeps the base's card. */
export const signInOffered = (threadId: string, server: string): Effect.Effect<boolean> =>
  isOwnPatchyName(server) || lookup === undefined
    ? Effect.succeed(!isOwnPatchyName(server))
    : lookup(threadId).pipe(
        Effect.map((servers) => offersSignIn(server, servers)),
        Effect.orElseSucceed(() => true),
      );

/** Whether a turn item may be stored: anything but a sign-in notice the rule above refuses. */
export const signInItemShown = (item: {
  readonly threadId: string;
  readonly mcpSignIn?: { readonly server: string } | undefined;
}): Effect.Effect<boolean> =>
  item.mcpSignIn === undefined
    ? Effect.succeed(true)
    : signInOffered(item.threadId, item.mcpSignIn.server);
