import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId } from "@patchy-desktop/contracts/baseSchemas";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import { ClaudeSettings } from "@patchy-desktop/contracts/settings";
import { writeFakeCli } from "@patchy-desktop/provider-testing/fakeCli";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { createModelSelection } from "@patchy-desktop/shared/model";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../config.ts";
import {
  SYNTHETIC_CLAUDE_CAPABLE_MODEL,
  SYNTHETIC_CLAUDE_MODEL_CATALOG,
} from "../provider/ClaudeModelCatalog.testFixtures.ts";
import { makeClaudeTextGeneration } from "../textGeneration/ClaudeTextGeneration.ts";

// Model the CLI's settings-source behavior. The only sign-in belongs to the selected home.
const cli = String.raw`
  import { readFileSync } from "node:fs";
  import { join } from "node:path";
  const args = process.argv.slice(2);
  const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const settings = JSON.parse(flag("--settings"));
  const isolated = args.includes("--strict-mcp-config") &&
    args.includes("--disable-slash-commands") && args.includes("--no-session-persistence") &&
    flag("--tools") === "" && flag("--disallowedTools") === "mcp__*" &&
    flag("--permission-mode") === "dontAsk" && !args.includes("--dangerously-skip-permissions") &&
    flag("--system-prompt") === "Classify the supplied evidence. Never take actions.";
  const safe = args.includes("--safe-mode") && settings.disableAllHooks === true && settings.autoMemoryEnabled === false &&
    settings.env?.CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK === "1" &&
    Array.isArray(settings.fallbackModel) && settings.fallbackModel.length === 0;
  const directory = process.env.LAUNCHER_HOME || process.env.CLAUDE_CONFIG_DIR;
  const config = JSON.parse(readFileSync(join(directory, "settings.json"), "utf8"));
  const signedIn = flag("--setting-sources") === "user" && !!config.env.ANTHROPIC_AUTH_TOKEN;
  if (!signedIn) throw Error("Signed out in Watchman");
  if (!safe || args.join(" ").includes(config.env.ANTHROPIC_AUTH_TOKEN)) throw Error("Unsafe launch");
  if (args.slice(-3).join(" ") === "auth status --json") {
    if (args.includes("-p") || args.includes("--json-schema") || readFileSync(0, "utf8")) throw Error("Unexpected inference");
    if (process.env.LAUNCHER_HOME) process.stdout.write(JSON.stringify({loggedIn: true, apiProvider: "firstParty", configDirectory: directory}));
    else process.stdout.write(process.env.STATUS === "oversized" ? '{"loggedIn":true}' + " ".repeat(65536) : process.env.STATUS);
    process.exitCode = Number(process.env.STATUS_EXIT);
  } else {
    if (process.env.REJECT_PERSISTENCE && args.includes("--no-session-persistence")) {
      process.stderr.write("error: unknown option '--no-session-persistence'");
      process.exit(1);
    }
    if (!isolated || !args.includes("-p") || flag("--effort") !== "low" ||
        !readFileSync(0, "utf8").includes("I’ll look tomorrow.")) throw Error("Wrong request");
    process.stdout.write(JSON.stringify({ structured_output: { decision: "yes" } }));
  }
`;

const decodeSettings = Schema.decodeEffect(ClaudeSettings);
const endpoint = "https://hub.example.invalid";
const route = {
  projectId: ProjectId.make("pilot"),
  modelSelection: createModelSelection(
    ProviderInstanceId.make("claude_work"),
    SYNTHETIC_CLAUDE_CAPABLE_MODEL,
    [{ id: "effort", value: "low" }],
  ),
};
const approved = { ...route, auth: { status: "authenticated" as const, endpoint } };
// The scheduler receives an already built instance. It supplies no Node services at call time.
const provider = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "patchy-watchman-claude-",
}).pipe(Layer.provideMerge(NodeServices.layer));
const setup = Effect.fn("test.watchmanClaude")(function* (options: {
  status?: string;
  exit?: number;
  launchArgs?: string;
  launcherSelectsHome?: boolean;
  managedHub?: string;
  managedMcp?: boolean;
  rejectPersistence?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* fs.makeTempDirectoryScoped();
  const cwd = yield* fs.makeTempDirectoryScoped();
  const binaryPath = writeFakeCli({ directory: homePath, name: "claude", source: cli });
  const managed = FileSystem.makeNoop({
    ...fs,
    exists: (file) =>
      file.endsWith("managed-mcp.json") ? Effect.succeed(!!options.managedMcp) : fs.exists(file),
    readDirectory: (file) =>
      file.endsWith("managed-settings.d")
        ? Effect.succeed(options.managedHub ? ["90-hub.json", "10-old.json", ".ignore.json"] : [])
        : fs.readDirectory(file),
    readFileString: (file) => {
      if (file.endsWith("managed-settings.json")) return Effect.succeed("{}");
      if (path.basename(path.dirname(file)) !== "managed-settings.d")
        return fs.readFileString(file);
      const url = file.endsWith("90-hub.json") ? options.managedHub : endpoint;
      return Effect.succeed(JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }));
    },
  });
  yield* fs.writeFileString(
    path.join(homePath, "settings.json"),
    JSON.stringify({
      env: { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: "fictional-test-token" },
    }),
  );
  const service = yield* makeClaudeTextGeneration(
    yield* decodeSettings({
      homePath: options.launcherSelectsHome ? cwd : homePath,
      binaryPath,
      launchArgs: options.launchArgs ?? "",
    }),
    {
      ...(yield* HostProcess.Environment),
      STATUS: options.status ?? '{"loggedIn":true,"apiProvider":"firstParty"}',
      STATUS_EXIT: String(options.exit ?? 0),
      LAUNCHER_HOME: options.launcherSelectsHome ? homePath : "",
      REJECT_PERSISTENCE: options.rejectPersistence ? "1" : "",
    },
    Effect.succeed(SYNTHETIC_CLAUDE_MODEL_CATALOG),
  ).pipe(Effect.provideService(FileSystem.FileSystem, managed));
  return { service, cwd };
}, Effect.provide(provider));

describe("Watchman with Claude Code", () => {
  it.effect(
    "uses the selected user's sign-in with tools, hooks, memory and project settings off",
    () =>
      Effect.gen(function* () {
        const { service, cwd } = yield* setup({});
        assert.deepEqual(yield* service.checkWatchmanAuth(approved), { apiProvider: "firstParty" });
        const answer = yield* service.generateWatchmanDecision!({
          ...route,
          cwd,
          question: "Is the decision still open?",
          evidence: JSON.stringify(["The offer expires today.", "I’ll look tomorrow."]),
        });
        assert.equal(answer, "yes");
      }),
  );

  it.effect("checks the hub in the account directory selected by the Claude launcher", () =>
    Effect.gen(function* () {
      const { service } = yield* setup({ launcherSelectsHome: true });
      assert.deepEqual(yield* service.checkWatchmanAuth(approved), { apiProvider: "firstParty" });
    }),
  );

  it.effect("uses the last managed hub and still refuses a different destination", () =>
    Effect.gen(function* () {
      const managedHub = "https://managed.example.invalid";
      const { service } = yield* setup({ managedHub });
      assert.equal(yield* service.checkWatchmanAuth(approved), "changed");
      assert.deepEqual(
        yield* service.checkWatchmanAuth({
          ...route,
          auth: { ...approved.auth, endpoint: managedHub },
        }),
        { apiProvider: "firstParty" },
      );
    }),
  );

  it.effect("holds managed MCP and never retries a check with session persistence", () =>
    Effect.gen(function* () {
      const managed = yield* setup({ managedMcp: true });
      assert.equal(yield* managed.service.checkWatchmanAuth(approved), "managedMcp");
      const { service, cwd } = yield* setup({ rejectPersistence: true });
      let attempts = 0;
      const error = yield* Effect.flip(
        service.generateWatchmanDecision!({
          ...route,
          cwd,
          question: "Still open?",
          evidence: "I’ll look tomorrow.",
          onDispatch: Effect.sync(() => {
            attempts++;
          }),
        }),
      );
      assert.include(error.detail, "isolated");
      assert.equal(attempts, 1);
    }),
  );

  it.effect("keeps the reported backend separate from the sign-in type", () =>
    Effect.gen(function* () {
      for (const apiProvider of ["vertex", "foundry", "gateway", "bedrock"]) {
        const { service } = yield* setup({
          status: JSON.stringify({ loggedIn: true, apiProvider }),
        });
        // The provider snapshot omits ANTHROPIC_BASE_URL for Bedrock.
        const auth =
          apiProvider === "bedrock"
            ? { status: "authenticated" as const, type: "bedrock" }
            : approved.auth;
        assert.deepEqual(yield* service.checkWatchmanAuth({ ...route, auth }), { apiProvider });
      }
    }),
  );

  it.effect("holds on signed-out, malformed, truncated or failed isolated status", () =>
    Effect.gen(function* () {
      for (const [status, exit, expected] of [
        ['{"loggedIn":false}', 1, "signedOut"],
        ['{"loggedIn":false}', 0, "signedOut"],
        ['{"loggedIn":false,"apiProvider":null,"configDirectory":null}', 1, "signedOut"],
        ['{"loggedIn":"true"}', 0, "unavailable"],
        ['{"loggedIn":true}', 1, "unavailable"],
        ["unknown option --safe-mode", 1, "unavailable"],
        ["oversized", 0, "unavailable"],
        ['{"loggedIn":true,"apiProvider":"bedrock"}', 0, "changed"],
      ] as const) {
        const { service } = yield* setup({ status, exit });
        assert.equal(yield* service.checkWatchmanAuth(approved), expected);
      }
    }),
  );

  it.effect(
    "refuses a different hub or reported account even while the provider snapshot is ready",
    () =>
      Effect.gen(function* () {
        const { service } = yield* setup({
          status: '{"loggedIn":true,"email":"other@example.invalid"}',
        });
        for (const auth of [
          { endpoint: "https://old.example.invalid" },
          { endpoint, email: "approved@example.invalid" },
        ]) {
          assert.equal(
            yield* service.checkWatchmanAuth({
              ...route,
              auth: { status: "authenticated", ...auth },
            }),
            "changed",
          );
        }
      }),
  );

  it.effect("refuses custom Claude settings before counting or sending a Watchman request", () =>
    Effect.gen(function* () {
      const { service, cwd } = yield* setup({ launchArgs: "--settings ./settings.json" });
      const error = yield* Effect.flip(
        service.generateWatchmanDecision!({
          ...route,
          cwd,
          onDispatch: Effect.die("unexpected model call"),
          question: "Is there a decision?",
          evidence: "None",
        }),
      );
      assert.include(error.detail, "without --settings");
    }),
  );
});
