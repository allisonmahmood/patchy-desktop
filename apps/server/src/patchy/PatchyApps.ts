// Patchy prototype: the apps behind the apps door (PatchyAppsTools.ts): Patchy Cloud's MCP endpoint,
// called with the connection's token as a request header only. Every string that comes back is
// scrubbed of the token, so an endpoint that echoes it can't hand it on. Provided with
// Assistants.layer, so the server gains no line.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { McpClient, McpClientError, McpProtocol, type McpSchema } from "effect/ai";
import * as HttpClient from "effect/http/HttpClient";

import { type PatchyConnection, readPatchyConnection } from "./PatchyConnection.ts";

/** An app behind the door, by the id agents call it by. */
export interface App {
  readonly app: string;
  /** How a person would name it. */
  readonly name: string;
}

/** One of an app's tools as the door sees it, scrubbed. */
export interface AppTool {
  readonly name: string;
  readonly title?: string | undefined;
  readonly description?: string | undefined;
  readonly inputSchema: unknown;
  readonly annotations?: { readonly readOnlyHint?: boolean | undefined } | undefined;
}

/** An app's tools and when they were fetched, in epoch milliseconds. */
export interface AppListing {
  readonly tools: ReadonlyArray<AppTool>;
  readonly fetchedAt: number;
}

/** A tool's answer, scrubbed: its text parts, how many other parts were left out, and whether it failed. */
export interface AppResult {
  readonly isError: boolean;
  readonly texts: ReadonlyArray<string>;
  readonly skipped: number;
}

/** Why an app couldn't answer, in words an agent can pass on. Never carries a credential. */
export class PatchyAppsError extends Schema.TaggedError<PatchyAppsError>()("PatchyAppsError", {
  app: Schema.String,
  message: Schema.String,
}) {}

/** One app behind the door. */
export interface AppConnection {
  readonly app: App;
  /** Its tools from a listing no older than `maxAgeMs`, fetched when the cached one is older. */
  readonly tools: (maxAgeMs: number) => Effect.Effect<AppListing, PatchyAppsError>;
  /** Calls the tool exactly as a listing handed it out. */
  readonly call: (
    tool: AppTool,
    input: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<AppResult, PatchyAppsError>;
}

export class PatchyApps extends Context.Service<
  PatchyApps,
  {
    /** The apps connected now. */
    readonly apps: ReadonlyArray<App>;
    readonly tools: (app: string, maxAgeMs: number) => Effect.Effect<AppListing, PatchyAppsError>;
    /** Calls one of an app's tools by name; its answer comes back as the app wrote it, scrubbed. */
    readonly call: (
      app: string,
      tool: AppTool,
      input: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<AppResult, PatchyAppsError>;
  }
>()("patchy-desktop/patchy/PatchyApps") {}

export const PATCHY_APP: App = { app: "patchy", name: "Patchy, your company's own tools" };

/** How long a listing serves full reach; read-only asks for a fresh one (PatchyAppsTools.ts). */
export const LISTING_MAX_AGE_MS = Duration.toMillis(Duration.minutes(5));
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
 * Drops the client a call failed on once it has closed, and only if it is still the one in use: a
 * late failure from a client already replaced never closes its replacement. Any other failure
 * belongs to its own call and leaves the client to the calls beside it.
 */
export const dropIfClosed = (
  opened: Ref.Ref<Option.Option<Open>>,
  opening: Semaphore.Semaphore,
  used: Open,
  error: McpClientError.McpClientError,
) =>
  error.reason._tag !== "ClosedError"
    ? Effect.void
    : opening.withPermits(1)(
        Effect.flatMap(Ref.get(opened), (held) =>
          Option.isSome(held) && held.value === used
            ? Ref.set(opened, Option.none()).pipe(
                Effect.andThen(Scope.close(used.scope, Exit.void)),
              )
            : Effect.void,
        ),
      );

/** A value with every occurrence of `secret` replaced, in its strings and its keys at any depth. */
export const scrubbed = (value: unknown, secret: string): unknown => {
  if (typeof value === "string") return value.replaceAll(secret, "[hidden]");
  if (Array.isArray(value)) return value.map((item) => scrubbed(item, secret));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key.replaceAll(secret, "[hidden]"),
        scrubbed(item, secret),
      ]),
    );
  }
  return value;
};

/**
 * One app over MCP's streamable HTTP: a client opened on first use and kept, dropped only once it
 * has closed, so one call's failure never cuts off the calls beside it. Nothing is retried by
 * itself, since a call may be a change.
 */
export const makeMcpApp = Effect.fn("PatchyApps.makeMcpApp")(function* (
  app: App,
  endpoint: { readonly url: string; readonly token: string },
) {
  const http = yield* HttpClient.HttpClient;
  const layerScope = yield* Effect.scope;
  const opened = yield* Ref.make<Option.Option<Open>>(Option.none());
  const opening = yield* Semaphore.make(1);
  // Separate from `opening`, so a refresh that fails can drop a client without waiting on itself.
  const refreshing = yield* Semaphore.make(1);
  const listed = yield* Ref.make<
    Option.Option<{ readonly raw: ReadonlyArray<McpSchema.Tool>; readonly at: number }>
  >(Option.none());
  const scrub = (text: string) => text.replaceAll(endpoint.token, "[hidden]");
  const closeOpened = Ref.getAndSet(opened, Option.none()).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (stale) => Scope.close(stale.scope, Exit.void),
      }),
    ),
  );
  yield* Effect.addFinalizer(() => closeOpened);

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

  const current = opening.withPermits(1)(
    Effect.flatMap(
      Ref.get(opened),
      Option.match({
        onSome: Effect.succeed,
        onNone: () => open.pipe(Effect.tap((fresh) => Ref.set(opened, Option.some(fresh)))),
      }),
    ),
  );
  const using = <A>(
    use: (mcp: McpClient.McpClient) => Effect.Effect<A, McpClientError.McpClientError>,
  ) =>
    Effect.flatMap(current.pipe(Effect.catch((error) => unreachable(app, error))), (used) =>
      use(used.client).pipe(
        Effect.catch((error) =>
          dropIfClosed(opened, opening, used, error).pipe(Effect.andThen(unreachable(app, error))),
        ),
      ),
    );

  const fresh = Effect.fn("PatchyApps.fresh")(function* (maxAgeMs: number) {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(listed);
    return Option.filter(cached, (entry) => now - entry.at <= maxAgeMs);
  });
  const fetchListing = Effect.fn("PatchyApps.fetchListing")(function* () {
    const raw = yield* using((mcp) => mcp.listTools());
    const entry = { raw, at: yield* Clock.currentTimeMillis };
    yield* Ref.set(listed, Option.some(entry));
    return entry;
  });
  // Each tool handed out, back to the tool as the app listed it, so the entry a call was authorised
  // from is the entry sent.
  const sources = new WeakMap<AppTool, McpSchema.Tool>();
  const view = (entry: {
    readonly raw: ReadonlyArray<McpSchema.Tool>;
    readonly at: number;
  }): AppListing => ({
    fetchedAt: entry.at,
    tools: entry.raw.map((tool) => {
      const shown: AppTool = {
        name: scrub(tool.name),
        title: tool.title === undefined ? undefined : scrub(tool.title),
        description: tool.description === undefined ? undefined : scrub(tool.description),
        inputSchema: scrubbed(tool.inputSchema, endpoint.token),
        annotations: { readOnlyHint: tool.annotations?.readOnlyHint },
      };
      sources.set(shown, tool);
      return shown;
    }),
  });
  const rawListing = (maxAgeMs: number) =>
    Effect.flatMap(
      fresh(maxAgeMs),
      Option.match({
        onSome: Effect.succeed,
        onNone: () =>
          refreshing.withPermits(1)(
            Effect.flatMap(
              fresh(maxAgeMs),
              Option.match({
                onSome: Effect.succeed,
                onNone: fetchListing,
              }),
            ),
          ),
      }),
    );

  const tools = (maxAgeMs: number) => Effect.map(rawListing(maxAgeMs), view);

  // Sends exactly the listing entry the caller was authorised from, with no second lookup; a
  // listing refreshed meanwhile changes nothing for this call. Read-only's 30-second freshness can
  // lapse by the moment between the check and the send.
  const call = Effect.fn("PatchyApps.call")(function* (
    shown: AppTool,
    input: Readonly<Record<string, unknown>>,
  ) {
    const tool = sources.get(shown);
    if (tool === undefined) {
      return yield* new PatchyAppsError({
        app: app.app,
        message: `${shown.name} wasn't in a listing from ${app.name.split(",")[0]}, so it wasn't run.`,
      });
    }
    const result = yield* using((mcp) =>
      mcp.callTool({ tool, arguments: { ...input } }, { timeout: CALL_TIMEOUT }),
    );
    const texts = result.content.flatMap((part) =>
      part.type === "text" ? [scrub(part.text)] : [],
    );
    return {
      isError: result.isError === true,
      texts,
      skipped: result.content.length - texts.length,
    } satisfies AppResult;
  });

  return { app, tools, call } satisfies AppConnection;
});

/** The apps as a service, from the app connections given. */
export const fromApps = (apps: ReadonlyArray<AppConnection>): PatchyApps["Service"] => {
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
    tools: Effect.fn("PatchyApps.tools")(function* (app, maxAgeMs) {
      return yield* (yield* find(app)).tools(maxAgeMs);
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
