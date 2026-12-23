import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { afterEach } from "vite-plus/test";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadsLayer } from "../mcp/McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../mcp/PreviewAutomationBroker.ts";
import { layerStandard } from "../mcp/toolkits/preview/handlers.ts";
import { PreviewStandardToolkit } from "../mcp/toolkits/preview/tools.ts";
import { BROWSER_ACCOUNT_CHANGED, patchyBrowserGate } from "./PatchyBrowser.ts";
import { setConnectionGeneration } from "./PatchyReach.ts";

afterEach(() => setConnectionGeneration(0));

/** A session credential's scope with the browser tools, stamped with sign-in `stamp` (or none). */
const scopeStamped = (stamp: number | undefined) => ({
  environmentId: EnvironmentId.make("environment-browser"),
  requestNamespace: "provider-session-browser",
  thread: {
    threadId: ThreadId.make("thread-browser"),
    providerSessionId: "provider-session-browser",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    ...(stamp === undefined ? {} : { patchyGeneration: stamp }),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
});

/** What `preview_status` answers for a credential, with no browser connected to the app. */
const statusFor = (stamp: number | undefined) =>
  Effect.gen(function* () {
    const toolkit = yield* PreviewStandardToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(layerStandard)),
    );
    const outcome = yield* toolkit
      .handle("preview_status", { timeoutMs: 50 })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.result);
    return outcome._tag === "Failure" ? outcome.failure.message : "answered";
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scopeStamped(stamp)),
    Effect.provide(
      Layer.mergeAll(PreviewAutomationBroker.layer, liveThreadsLayer).pipe(
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );

describe("the app's browser across a sign-in change", () => {
  it.effect("refuses a credential stamped with an earlier sign-in, and no other", () =>
    Effect.gen(function* () {
      setConnectionGeneration(3);
      const stale = yield* patchyBrowserGate({ patchyGeneration: 1 }).pipe(Effect.flip);
      assert.strictEqual(stale.message, BROWSER_ACCOUNT_CHANGED);
      // The sign-in held now, and a session without Patchy (unstamped), pass.
      yield* patchyBrowserGate({ patchyGeneration: 3 });
      yield* patchyBrowserGate({});
    }),
  );

  it.effect("the preview tools refuse the stale credential before reaching the browser", () =>
    Effect.gen(function* () {
      setConnectionGeneration(3);
      assert.strictEqual(yield* statusFor(1), BROWSER_ACCOUNT_CHANGED);
      // The others go on to the browser (none is connected here, so it says that instead).
      assert.notStrictEqual(yield* statusFor(3), BROWSER_ACCOUNT_CHANGED);
      assert.notStrictEqual(yield* statusFor(undefined), BROWSER_ACCOUNT_CHANGED);
    }),
  );
});
