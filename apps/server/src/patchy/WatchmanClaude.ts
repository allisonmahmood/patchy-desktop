import { TrimmedNonEmptyString } from "@patchy-desktop/contracts/baseSchemas";
import type { ClaudeSettings } from "@patchy-desktop/contracts/settings";
import { collectUint8StreamText } from "@patchy-desktop/provider-core/server/collectStreamText";
import type { ProviderTextGeneration } from "@patchy-desktop/provider-core/server/textGeneration";
import { resolveSpawnCommand } from "@patchy-desktop/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { hasClaudeManagedMcpConfig } from "../provider/Drivers/ClaudeHome.ts";
import {
  customClaudeApiEndpointHost,
  readClaudeSettingsEnv,
} from "../provider/Drivers/ClaudeSkills.ts";

// Safe mode preserves the selected user's login and model preferences. A user-configured
// fallback chain must never forward evidence to a different model.
export const watchmanClaudeSettings = {
  disableAllHooks: true,
  autoMemoryEnabled: false,
  fallbackModel: [],
  env: { CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1" },
};
const authSources = ["--setting-sources", "user", "--safe-mode"] as const;
export const watchmanClaudeArgs = [
  ...authSources,
  "--disallowedTools",
  "mcp__*",
  "--system-prompt",
  "Classify the supplied evidence. Never take actions.",
] as const;

// auth status has no turn or tools. Pass only the root settings it needs, before the subcommand.
const statusArgs = [
  ...authSources,
  "--settings",
  Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))(watchmanClaudeSettings),
  "auth",
  "status",
  "--json",
] as const;

const decodeStatus = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.Boolean,
      configDirectory: Schema.optional(Schema.NullOr(Schema.String)),
      apiProvider: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
      email: Schema.optional(Schema.NullOr(Schema.String)),
      orgId: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);

// A normal provider snapshot doesn't prove that a tool-free Claude can use the same sign-in.
// No prompt or evidence goes to this command. Never surface the CLI's output or environment.
export const makeWatchmanClaudeAuth = Effect.fn("WatchmanClaude.makeAuth")(function* (
  settings: ClaudeSettings,
  env: NodeJS.ProcessEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const check: NonNullable<ProviderTextGeneration["checkWatchmanAuth"]> = Effect.fn(
    "WatchmanClaude.checkAuth",
  )(
    function* ({ auth }) {
      if (yield* hasClaudeManagedMcpConfig()) return "managedMcp" as const;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "patchy-check-" });
      const command = yield* resolveSpawnCommand(settings.binaryPath || "claude", statusArgs, {
        env,
      });
      const child = yield* spawner.spawn(
        ChildProcess.make(command.command, command.args, {
          env,
          cwd,
          shell: command.shell,
          stdin: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, , exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 64 * 1024 }),
          Stream.runDrain(child.stderr),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      const status = Option.getOrUndefined(decodeStatus(stdout.text));
      if (!status || stdout.truncated || stdout.invalidUtf8) return "unavailable" as const;
      if (!status.loggedIn) return "signedOut" as const;
      if (exitCode !== 0) return "unavailable" as const;

      // The settings file can change without a provider refresh. Match the origin displayed
      // at approval and compare account fields when Claude reports them.
      // An account launcher can set CLAUDE_CONFIG_DIR inside the child.
      const directory = status.configDirectory;
      if (directory != null && !path.isAbsolute(directory)) return "unavailable" as const;
      const user = yield* readClaudeSettingsEnv(
        directory ? { homePath: directory } : settings,
        cwd,
        env,
        { includeManagedDropIns: true },
      );
      const url = user.ANTHROPIC_BASE_URL ?? env.ANTHROPIC_BASE_URL;
      const endpoint = customClaudeApiEndpointHost(url) ? URL.parse(url ?? "")?.origin : undefined;
      // Only Bedrock has a distinct auth type in ClaudeProvider. It takes precedence
      // over ANTHROPIC_BASE_URL. Pin other backends by the CLI's actual report.
      const bedrock = auth.type === "bedrock";
      if (
        (!bedrock && endpoint !== auth.endpoint) ||
        (status.apiProvider && (status.apiProvider === "bedrock") !== bedrock) ||
        (auth.email && status.email && status.email.toLowerCase() !== auth.email.toLowerCase()) ||
        (auth.workspaceId && status.orgId && auth.workspaceId !== status.orgId)
      )
        return "changed" as const;
      return status.apiProvider ? { apiProvider: status.apiProvider } : {};
    },
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
    Effect.scoped,
    Effect.orElseSucceed(() => "unavailable" as const),
  );
  return check;
});
