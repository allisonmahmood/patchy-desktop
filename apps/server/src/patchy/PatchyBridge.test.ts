// oxlint-disable effecttsgo/node-builtin-import -- The bridge needs a real Node stream to observe stdin closing.
// The stdio bridge Patchy MCP rides on for ACP agents without HTTP MCP (the base app's own bridge).
import * as NodeStream from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { runAcpMcpStdioBridge } from "../mcp/AcpMcpStdioBridge.ts";

describe("the stdio bridge", () => {
  it.effect("ends once its stdin closes, aborting a request that never answers", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<AbortSignal | undefined>();
      const input = new NodeStream.PassThrough();
      const bridge = yield* runAcpMcpStdioBridge({
        endpoint: "http://127.0.0.1:1/mcp",
        authorization: "Bearer bridge-test",
        input,
        output: { write: () => undefined },
        fetchImplementation: (_url, init) => {
          Deferred.doneUnsafe(started, Effect.succeed(init?.signal ?? undefined));
          return new Promise(() => {});
        },
      }).pipe(Effect.forkChild);

      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" })}\n`);
      const signal = yield* Deferred.await(started);
      input.end();
      yield* TestClock.adjust("3 seconds");
      yield* Fiber.join(bridge);
      expect(signal?.aborted).toBe(true);
    }),
  );
});
