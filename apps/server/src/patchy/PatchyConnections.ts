import { isOwnPatchyName, signInOffered } from "@patchy-desktop/provider-core/server/patchy";
// Patchy prototype: the app's own Patchy connection owns the name `patchy`: a person's server called
// that is never imported or saved, and no chat offers a sign-in to one, or to an app server it doesn't
// get. Hooks: ws.ts (imports), serverSettings.ts (saves), ProviderEventIngestor.ts and
// McpSignInNotices.ts (sign-ins); Assistants.ts installs the thread lookup.
import { type ServerSettingsPatch, ServerSettingsError } from "@patchy-desktop/contracts/settings";
import * as Effect from "effect/Effect";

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

/** Whether a turn item may be stored: anything but a sign-in notice the rule above refuses. */
export const signInItemShown = (item: {
  readonly threadId: string;
  readonly mcpSignIn?: { readonly server: string } | undefined;
}): Effect.Effect<boolean> =>
  item.mcpSignIn === undefined
    ? Effect.succeed(true)
    : signInOffered(item.threadId, item.mcpSignIn.server);
