// Patchy prototype: the apps behind the apps door (PatchyAppsTools.ts): Patchy Cloud's MCP endpoint,
// called with the connection's token, sent only as a request header and never to an agent, a log, an
// error or a process's arguments. Tool lists are cached a few minutes. Provided with Assistants.layer,
// so the server gains no line.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { McpClient, McpClientError, McpProtocol, type McpSchema } from "effect/ai";
import * as HttpClient from "effect/http/HttpClient";

import { type PatchyConnection, readPatchyConnection } from "./PatchyConnection.ts";

/** An app behind the door, by the id agents call it by. */
export interface App {
  readonly app: string;
  /** How a person would name it. */
  readonly name: string;
}

/** Why an app couldn't answer, in words an agent can pass on. Never carries a credential. */
export class PatchyAppsError extends Schema.TaggedError<PatchyAppsError>()("PatchyAppsError", {
  app: Schema.String,
  message: Schema.String,
}) {}

export class PatchyApps extends Context.Service<
  PatchyApps,
  {
    /** The apps connected now. */
    readonly apps: ReadonlyArray<App>;
    /** An app's tools, as it lists them; cached for a few minutes. */
    readonly tools: (app: string) => Effect.Effect<ReadonlyArray<McpSchema.Tool>, PatchyAppsError>;
    /** Calls one of an app's tools and returns its result as the app wrote it, errors included. */
    readonly call: (
      app: string,
      tool: McpSchema.Tool,
      input: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<McpSchema.CallToolResult, PatchyAppsError>;
  }
>()("patchy-desktop/patchy/PatchyApps") {}

export const PATCHY_APP: App = { app: "patchy", name: "Patchy, your company's own tools" };

const TOOLS_FOR = Duration.minutes(5);
// Patchy's handlers run as the person; a slow one still answers well inside this.
const CALL_TIMEOUT = Duration.minutes(2);

/**
 * A plain sentence for a failure, from its kind alone: an error's own text can carry a request, so
 * none of it is passed on or logged.
 */
const unreachable = (app: App, error: McpClientError.McpClientError) => {
  const reason = error.reason;
  const status = reason._tag === "HttpError" ? reason.status : undefined;
  const why =
    status === 401 || status === 403
      ? "turned this app's sign-in down"
      : reason._tag === "TimeoutError"
        ? "took too long to answer"
        : "couldn't be reached";
  return Effect.logWarning("An app behind the apps door didn't answer", {
    app: app.app,
    reason: reason._tag,
    status,
  }).pipe(
    Effect.andThen(
      Effect.fail(
        new PatchyAppsError({
          app: app.app,
          message: `${app.name.split(",")[0]} ${why}. Try again in a moment; if it keeps happening, tell the person.`,
        }),
      ),
    ),
  );
};

interface Open {
  readonly client: McpClient.McpClient;
  readonly scope: Scope.Closeable;
}

/**
 * One app over MCP's streamable HTTP: a client opened on first use and kept, opened again after a
 * failure. Nothing is retried by itself, since a call may be a change.
 */
export const makeMcpApp = Effect.fn("PatchyApps.makeMcpApp")(function* (
  app: App,
  endpoint: { readonly url: string; readonly token: string },
) {
  const http = yield* HttpClient.HttpClient;
  const layerScope = yield* Effect.scope;
  const state = yield* SynchronizedRef.make<Option.Option<Open>>(Option.none());
  const listed = yield* SynchronizedRef.make<
    Option.Option<{ readonly tools: ReadonlyArray<McpSchema.Tool>; readonly at: number }>
  >(Option.none());
  yield* Effect.addFinalizer(() =>
    SynchronizedRef.get(state).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (open) => Scope.close(open.scope, Exit.void),
        }),
      ),
    ),
  );

  const open = Effect.gen(function* () {
    const scope = yield* Scope.fork(layerScope);
    const client = yield* McpClient.make({
      name: "patchy-desktop",
      version: "0",
      timeout: CALL_TIMEOUT,
    }).pipe(
      Effect.provideServiceEffect(
        McpClient.Transport,
        McpClient.http({
          url: endpoint.url,
          protocol: McpProtocol.v2025_11_25,
          headers: { Authorization: `Bearer ${endpoint.token}` },
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, http),
      Scope.provide(scope),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    );
    return { client, scope } satisfies Open;
  });

  const client = SynchronizedRef.modifyEffect(state, (current) =>
    Option.match(current, {
      onSome: (found) => Effect.succeed([found.client, current] as const),
      onNone: () => Effect.map(open, (opened) => [opened.client, Option.some(opened)] as const),
    }),
  );
  /** Drops a client that failed, so the next use opens a new one. */
  const forget = SynchronizedRef.getAndSet(state, Option.none()).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (stale) => Scope.close(stale.scope, Exit.void),
      }),
    ),
    Effect.andThen(SynchronizedRef.set(listed, Option.none())),
  );
  const using = <A>(
    use: (client: McpClient.McpClient) => Effect.Effect<A, McpClientError.McpClientError>,
  ) =>
    client.pipe(
      Effect.flatMap(use),
      Effect.catch((error) => forget.pipe(Effect.andThen(unreachable(app, error)))),
    );

  const tools = SynchronizedRef.modifyEffect(listed, (cached) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (Option.isSome(cached) && now - cached.value.at < Duration.toMillis(TOOLS_FOR)) {
        return [cached.value.tools, cached] as const;
      }
      const fresh = yield* using((mcp) => mcp.listTools());
      return [fresh, Option.some({ tools: fresh, at: now })] as const;
    }),
  );

  const call = (tool: McpSchema.Tool, input: Readonly<Record<string, unknown>>) =>
    using((mcp) => mcp.callTool({ tool, arguments: { ...input } }, { timeout: CALL_TIMEOUT }));

  return { app, tools, call };
});

/** The apps as a service, from the app connections given. */
export const fromApps = (
  apps: ReadonlyArray<{
    readonly app: App;
    readonly tools: Effect.Effect<ReadonlyArray<McpSchema.Tool>, PatchyAppsError>;
    readonly call: (
      tool: McpSchema.Tool,
      input: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<McpSchema.CallToolResult, PatchyAppsError>;
  }>,
): PatchyApps["Service"] => {
  const byId = new Map(apps.map((entry) => [entry.app.app, entry]));
  const find = (app: string) => {
    const found = byId.get(app);
    return found === undefined
      ? Effect.fail(
          new PatchyAppsError({
            app,
            message: `There's no app called "${app}" here. The apps are: ${apps.map((entry) => entry.app.app).join(", ") || "none"}.`,
          }),
        )
      : Effect.succeed(found);
  };
  return PatchyApps.of({
    apps: apps.map((entry) => entry.app),
    tools: Effect.fn("PatchyApps.tools")(function* (app) {
      return yield* (yield* find(app)).tools;
    }),
    call: Effect.fn("PatchyApps.call")(function* (app, tool, input) {
      return yield* (yield* find(app)).call(tool, input);
    }),
  });
};

/** The apps for a Patchy connection: Patchy itself while connected, none otherwise. */
export const make = Effect.fn("PatchyApps.make")(function* (
  connection: PatchyConnection | undefined,
) {
  if (connection === undefined) return fromApps([]);
  return fromApps([yield* makeMcpApp(PATCHY_APP, connection.mcp)]);
});

export const layer = Layer.effect(
  PatchyApps,
  Effect.suspend(() => make(readPatchyConnection())),
);
