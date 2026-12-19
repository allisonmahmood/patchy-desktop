import * as NodeWorkerThreads from "node:worker_threads";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Request = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("read"),
    input: Schema.Struct({
      patch: Schema.String,
      tool: Schema.String,
      args: Schema.Record(Schema.String, Schema.Json),
    }),
  }),
  Schema.Struct({ action: Schema.Literal("ask"), evidence: Schema.Json }),
  Schema.Struct({
    action: Schema.Literals(["wake", "quiet"]),
    data: Schema.optionalKey(Schema.Json),
    cursor: Schema.NullOr(Schema.String.check(Schema.isMaxLength(1024))),
  }),
]);

export type CheckRequest = typeof Request.Type;
export type ReadInput = Extract<CheckRequest, { action: "read" }>["input"];
export type CheckResult = Exclude<CheckRequest, { action: "ask" | "read" }>;

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Request));
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  message: Schema.String,
}) {}
export const hold = (message: string) => new CheckFailed({ message });
const invalid = () => hold("The check couldn’t finish. Check its code and limits.");
const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

// Runs *inside* QuickJS. The worker only exchanges bounded JSON strings with this VM. The
// asynchronous function has no lexical access to the bridge, Node, or even a host function.
const guest = String.raw`
  (() => {
    const { code, now, due, cursor, validate } = JSON.parse(input);
    delete globalThis.input;
    const run = (async () => {}).constructor(
      "tools", "watchman", "wake", "now", "due", "cursor", "checkpoint",
      '"use strict";\n' + code
    );
    let next = cursor, send, request, result, failed = false;
    const call = (action) => {
      if (send) { failed = true; throw Error(); }
      request = JSON.stringify(action);
      return new Promise(resolve => { send = resolve; });
    };
    const tools = { read_patch: input => call({ action: "read", input }) };
    const watchman = evidence => call({ action: "ask", evidence });
    const wake = data => ({ action: "wake", data });
    const checkpoint = value => { next = value; };
    if (validate) result = JSON.stringify({ action: "quiet", cursor: null });
    else run(tools, watchman, wake, now, due, cursor, checkpoint).then(value => {
      if (send || (value !== undefined && value?.action !== "wake")) { failed = true; return; }
      result = JSON.stringify({ action: value?.action ?? "quiet", data: value?.data, cursor: next });
    }, () => { failed = true; });
    return reply => {
      if (failed) throw Error();
      if (reply !== undefined) {
        const resolve = send;
        request = send = undefined;
        resolve(JSON.parse(reply));
      } else {
        return request ?? result;
      }
    };
  })()
`;

// Like the speech worker, an inline, fixed entry also works in a single-executable host. Only
// this constant runs as Node code. The program and every external value travel as data.
const entry = String.raw`
  const { parentPort, workerData } = require("node:worker_threads");
  const load = require("node:module").createRequire(workerData.base);
  const { newQuickJSWASMModuleFromVariant } = load("quickjs-emscripten-core");
  const variant = load("@jitl/quickjs-singlefile-cjs-release-sync").default;
  newQuickJSWASMModuleFromVariant(variant).then(engine => {
    const vm = engine.newContext();
    vm.runtime.setMemoryLimit(8 * 1024 * 1024);
    vm.runtime.setMaxStackSize(256 * 1024);
    let deadline;
    vm.runtime.setInterruptHandler(() => performance.now() > deadline);
    let exchange;
    const take = r => { if (r.error) throw Error(); return r.value; };
    parentPort.on("message", text => {
      deadline = performance.now() + 100;
      const value = vm.newString(text);
      if (!exchange) {
        vm.setProp(vm.global, "input", value);
        exchange = take(vm.evalCode(workerData.guest));
      } else {
        take(vm.callFunction(exchange, vm.undefined, value)).dispose();
      }
      value.dispose();
      take(vm.runtime.executePendingJobs(256));
      if (vm.runtime.hasPendingJob()) throw Error();
      const request = take(vm.callFunction(exchange, vm.undefined));
      if (vm.typeof(request) !== "string") throw Error();
      const json = vm.getString(request);
      request.dispose();
      if (json.length > 16384) throw Error();
      // Keep guest-controlled nesting away from the host's recursive schema decoders.
      const bounded = (value, depth) => {
        if (depth > 64) throw Error();
        if (value && typeof value === "object")
          for (const child of Object.values(value)) bounded(child, depth + 1);
      };
      bounded(JSON.parse(json), 0);
      parentPort.postMessage(json);
    });
  });
`;

const start = Effect.try({
  // An error racing teardown must never become an uncaught error on the server. Each
  // pending exchange listens for its own failure and times out independently.
  try: () =>
    new NodeWorkerThreads.Worker(entry, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: { base: import.meta.url, guest },
      resourceLimits: { maxOldGenerationSizeMb: 32, stackSizeMb: 2 },
    }).on("error", () => {}),
  catch: invalid,
});

const exchange = (worker: NodeWorkerThreads.Worker, text: string) =>
  Effect.callback<string, CheckFailed>((resume) => {
    const detach = () => {
      worker.off("error", fail);
      worker.off("exit", fail);
      worker.off("message", receive);
    };
    const fail = () => {
      detach();
      resume(Effect.fail(invalid()));
    };
    const receive = (message: unknown) => {
      if (typeof message !== "string" || bytes(message) > 16_384) return fail();
      detach();
      resume(Effect.succeed(message));
    };
    worker.on("error", fail).on("exit", fail).on("message", receive);
    worker.postMessage(text, []);
    return Effect.sync(detach);
  }).pipe(
    Effect.timeoutOrElse({ duration: "3 seconds", orElse: () => Effect.fail(invalid()) }),
    Effect.flatMap(decode),
    Effect.mapError(invalid),
  );

export interface ScriptInput {
  readonly code: string;
  readonly now: string;
  readonly due: boolean;
  readonly cursor: string | null;
}

type Answer = (
  request: Extract<CheckRequest, { action: "read" | "ask" }>,
) => Effect.Effect<unknown, CheckFailed>;

/** No answer handler means compile only, even when the script tries to call a tool. */
export const runScript = Effect.fn("Watchman.runScript")(function* (
  input: ScriptInput,
  answer?: Answer,
) {
  return yield* Effect.acquireUseRelease(
    start,
    (worker) =>
      Effect.gen(function* () {
        let text = encode({ ...input, validate: !answer });
        let reads = 0;
        let asks = 0;
        for (;;) {
          const request = yield* exchange(worker, text);
          if (request.action !== "read" && request.action !== "ask") {
            if (request.data !== undefined && bytes(encode(request.data)) > 8192) {
              return yield* hold("The check returned too much data.");
            }
            return request;
          }
          if (!answer || (request.action === "read" ? ++reads > 6 : ++asks > 1)) {
            return yield* hold("The check exceeded its call limit.");
          }
          text = encode(yield* answer(request));
          if (bytes(text) > 40_000)
            return yield* hold("The read was too large. Request fewer fields.");
        }
      }),
    (worker) => Effect.promise(() => worker.terminate()),
  );
});
