import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { beforeEach, vi } from "vite-plus/test";

import { ThreadId, ProjectId } from "@patchy-desktop/contracts/baseSchemas";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import { layerEmpty } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Watchman from "./Watchman.ts";
import * as ServerConfig from "../config.ts";
import { layer, layerApps, PatchyAccount } from "./PatchyAccount.ts";
import { readConnectionFile } from "./PatchyConnection.ts";
import { discover, isDevInstance } from "./PatchySignIn.ts";

const services = Layer.mergeAll(
  layerEmpty,
  ServerSettings.layerTest(),
  FetchHttpClient.layer,
  NodeCrypto.layer,
  NodeServices.layer,
  ServerConfig.layerTest(process.cwd(), { prefix: "patchy-brightline-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);

const patchTools = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ name: Schema.String, kind: Schema.String })),
});
const deals = Schema.Struct({
  result: Schema.Struct({ deals: Schema.Array(Schema.Struct({ title: Schema.String })) }),
});

// Opt in with the local Brightline connection created by scripts/patchy-dev-connection.sh.
const connection = process.env.PATCHY_TEST_BRIGHTLINE;
beforeEach(() => {
  vi.stubEnv("PATCHY_DESKTOP_INSTANCE", "none");
  vi.stubEnv("PATCHY_DESKTOP_CONNECTION", connection);
  return () => vi.unstubAllEnvs();
});

it.effect.skipIf(!connection)(
  "the sidebar and the agent can both use Brightline's New Business patch",
  () =>
    Effect.gen(function* () {
      const { file, problem } = readConnectionFile();
      assert.isDefined(file, problem ?? "Set PATCHY_TEST_BRIGHTLINE to the Brightline file.");
      const instance = new URL(file.instanceUrl);
      assert.isTrue(isDevInstance(instance), "Use a local Cloud instance.");
      assert.strictEqual(file.mcp.url, `${instance.origin}/mcp`);
      const endpoints = yield* discover(instance.origin);
      assert.strictEqual(endpoints.resource, file.mcp.url);

      const account = yield* PatchyAccount;
      const { patches, error, generation } = yield* account.listPatches(true);
      assert.isNull(error);
      const sales = patches.find((patch) => patch.name === "new-business");
      assert.isDefined(sales);
      assert.strictEqual(sales.address, `${instance.origin}/brightline/new-business`);

      const app = account.app;
      assert.isDefined(app);
      const listing = yield* app.tools(0, generation);
      const open = listing.tools.find((tool) => tool.name === "open_patch");
      const read = listing.tools.find((tool) => tool.name === "read_patch");
      assert.isDefined(open);
      assert.isDefined(read);
      const opened = yield* app.call(open, { patch: sales.address }, generation);
      assert.isFalse(opened.isError);
      const patch = yield* Schema.decodeUnknownEffect(patchTools)(opened.structured);
      assert.strictEqual(patch.tools.find((tool) => tool.name === "listDeals")?.kind, "read");
      const result = yield* app.call(
        read,
        { patch: sales.address, tool: "listDeals", args: {} },
        generation,
      );
      assert.isFalse(result.isError);
      const page = yield* Schema.decodeUnknownEffect(deals)(result.structured);
      assert.isAbove(page.result.deals.length, 0);

      // Exercise the scheduled read through the real MCP client and sandbox as well. This
      // account and all the deals are local fixtures. There is no model or run dispatch here.
      const watchman = yield* Watchman.make;
      const thread = {
        id: ThreadId.make("local"),
        projectId: ProjectId.make("brightline"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "fixture" },
      };
      const ref = { patch: sales.address, tool: "listDeals" };
      const check = yield* watchman.prepare(
        {
          condition: "Prepare a list when deals are available.",
          reads: [ref],
          code: `const { result } = await tools.read_patch(${JSON.stringify({ ...ref, args: {} })});
               if (result.deals.length) return wake({ count: result.deals.length })`,
        },
        thread,
        null,
      );
      const { state, data } = yield* watchman.run(
        {
          check,
          previous: undefined,
          now: "2026-10-12T16:30:00Z",
          due: false,
          repeat: true,
        },
        Effect.succeed(thread),
      );
      assert.equal(state.status.outcome, "wake", state.status.reason);
      assert.equal(state.status.modelCalls, 0);
      assert.equal(data, JSON.stringify({ count: page.result.deals.length }));
    }).pipe(
      Effect.provide(layerApps.pipe(Layer.provideMerge(layer), Layer.provideMerge(services))),
    ),
);
