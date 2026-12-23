import type { ProjectId } from "@patchy-desktop/contracts/baseSchemas";
import type { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import {
  isProviderAvailable,
  isProviderTextGenerationCapable,
  type ServerProvider,
} from "@patchy-desktop/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@patchy-desktop/contracts/settings";
import { parseCliArgs } from "@patchy-desktop/shared/cliArgs";
import { exhaustedUsageWindow } from "@patchy-desktop/shared/usageLimits";
import * as Schema from "effect/Schema";
import { claudeLaunchArgParseOptions } from "../provider/Drivers/ClaudeSkills.ts";

// --settings can redirect an otherwise pinned Claude call, including through a mutable file.
// Never read such a file in a check, even relative to the neutral working directory.
export const hasClaudeSettings = (args: string) =>
  parseCliArgs(args, claudeLaunchArgParseOptions).flags.settings !== undefined;

const RouteOptions = Schema.Struct({
  homePath: Schema.optionalKey(Schema.String),
  shadowHomePath: Schema.optionalKey(Schema.String),
  binaryPath: Schema.optionalKey(Schema.String),
  launchArgs: Schema.optionalKey(Schema.String),
});
export const routeOptions = Schema.decodeUnknownOption(RouteOptions);

/** Use the same eligibility test before Allow and at the native text generation boundary. */
export function canAskWatchman(
  provider: ServerProvider,
  selection: ModelSelection,
  settings: ServerSettings,
  projectId: ProjectId | null,
  now: number,
) {
  const instance = settings.providerInstances[selection.instanceId];
  const options = routeOptions(instance?.config ?? {});
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated" &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider) &&
    provider.models.some(
      (candidate) =>
        candidate.slug === selection.model && candidate.supportsTextGeneration !== false,
    ) &&
    options._tag === "Some" &&
    (provider.driver === "codex" ||
      (provider.driver === "claudeAgent" && !hasClaudeSettings(options.value.launchArgs ?? ""))) &&
    !exhaustedUsageWindow(provider, now, selection.model) &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId)
  );
}
