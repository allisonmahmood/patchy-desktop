// Patchy prototype: the apps behind the apps door (PatchyAppsTools.ts). Patchy itself is
// PatchyAccount's, whose client adds the current token as a header only and refreshes once on a
// refusal; every string that comes back is scrubbed of the token, so an echo can't hand it on.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as McpClient from "effect/ai/McpClient";
import * as McpClientError from "effect/ai/McpClientError";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import * as HttpClient from "effect/http/HttpClient";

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
  /** Its structured content, scrubbed too; the app reads a refusal's code from it. */
  readonly structured?: unknown;
}

/** Why an app couldn't answer, in words an agent can pass on. Never carries a credential. */
export class PatchyAppsError extends Schema.TaggedError<PatchyAppsError>()("PatchyAppsError", {
  app: Schema.String,
  message: Schema.String,
}) {}

/**
 * One app behind the door. `generation` is the connection generation the caller's session was set
 * up under: Patchy's app answers only as that sign-in and refuses another's (PatchyAccount.ts).
 */
export interface AppConnection {
  readonly app: App;
  /** Its tools from a listing no older than `maxAgeMs`, fetched when the cached one is older. */
  readonly tools: (
    maxAgeMs: number,
    generation: number,
  ) => Effect.Effect<AppListing, PatchyAppsError>;
  /** Calls the tool exactly as a listing handed it out. */
  readonly call: (
    tool: AppTool,
    input: Readonly<Record<string, unknown>>,
    generation: number,
  ) => Effect.Effect<AppResult, PatchyAppsError>;
}

export class PatchyApps extends Context.Service<
  PatchyApps,
  {
    /** The apps connected now. */
    readonly apps: ReadonlyArray<App>;
    /** An app's tools, as connection generation `generation` (AppConnection). */
    readonly tools: (
      app: string,
      maxAgeMs: number,
      generation: number,
    ) => Effect.Effect<AppListing, PatchyAppsError>;
    /** Calls one of an app's tools by name; its answer comes back as the app wrote it, scrubbed. */
    readonly call: (
      app: string,
      tool: AppTool,
      input: Readonly<Record<string, unknown>>,
      generation: number,
    ) => Effect.Effect<AppResult, PatchyAppsError>;
  }
>()("patchy-desktop/patchy/PatchyApps") {}

export const PATCHY_APP: App = { app: "patchy", name: "Patchy, your company's own tools" };

/** How long a listing serves full reach; read-only asks for a fresh one (PatchyAppsTools.ts). */
export const LISTING_MAX_AGE_MS = Duration.toMillis(Duration.minutes(5));
// Patchy's handlers run as the person; a slow one still answers well inside this.
const CALL_TIMEOUT = Duration.minutes(2);

/**
 * What an agent is told when a call that may change something lost its answer: it may already
 * have happened, so check before repeating it. Patchy's change_patch applies one change key once,
 * but only for the same connection and within the key's day, so that is when a retry is safe.
 */
export const unknownResult = (app: string, tool: string, keyed: boolean) =>
  keyed
    ? `${app}'s answer to ${tool} didn't arrive, so whether the change went through is unknown. Retrying with the same key is safe only as the same sign-in and within a day of the first try: ${app} applies a key once per connection. Otherwise check before repeating it.`
    : `${app}'s answer to ${tool} didn't arrive, so whether it went through is unknown. Check before repeating it: it may already have happened.`;

/** A call that may change something, as a failure's wording needs it. */
interface Change {
  readonly tool: string;
  readonly keyed: boolean;
}

/**
 * A plain sentence for a failure, from its kind alone: an error's own text can carry a request, so
 * none of it is passed on or logged. A refused sign-in ran nothing; any other failure of a call
 * that may change something leaves its result unknown.
 */
const unreachable = (app: App, error: McpClientError.McpClientError, change?: Change) => {
  const reason = error.reason;
  const status = reason._tag === "HttpError" ? reason.status : undefined;
  const name = app.name.split(",")[0] ?? app.app;
  const message =
    status === 401 || status === 403
      ? `${name}'s sign-in in this app has ended or was signed out. Tell the person to sign in to Patchy again from the app's sidebar, then try again.`
      : change !== undefined
        ? unknownResult(name, change.tool, change.keyed)
        : `${name} ${reason._tag === "TimeoutError" ? "took too long to answer" : "couldn't be reached"}. Try again in a moment; if it keeps happening, tell the person.`;
  return Effect.logWarning("An app behind the apps door didn't answer", {
    app: app.app,
    reason: reason._tag,
    status,
  }).pipe(Effect.andThen(Effect.fail(new PatchyAppsError({ app: app.app, message }))));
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

/** `text` with every occurrence of each secret replaced. */
const hide = (text: string, secrets: ReadonlyArray<string>) =>
  secrets.reduce(
    (hidden, secret) => (secret === "" ? hidden : hidden.replaceAll(secret, "[hidden]")),
    text,
  );

/** A value with every occurrence of each secret replaced, in its strings and its keys at any depth. */
const scrubbed = (value: unknown, secret: string | ReadonlyArray<string>): unknown => {
  const secrets = typeof secret === "string" ? [secret] : secret;
  if (typeof value === "string") return hide(value, secrets);
  if (Array.isArray(value)) return value.map((item) => scrubbed(item, secrets));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [hide(key, secrets), scrubbed(item, secrets)]),
    );
  }
  return value;
};

/**
 * One app over MCP's streamable HTTP, its client kept and dropped only once closed; nothing retried
 * (a call may be a change). A fixed `token` is sent as a header; without one the client in context
 * adds it, and `secrets` names what to scrub.
 */
export const makeMcpApp = Effect.fn("PatchyApps.makeMcpApp")(function* (
  app: App,
  endpoint: {
    readonly url: string;
    readonly token?: string | undefined;
    readonly secrets?: (() => ReadonlyArray<string>) | undefined;
  },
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
  const secrets = () =>
    endpoint.secrets?.() ?? (endpoint.token === undefined ? [] : [endpoint.token]);
  const scrub = (text: string) => hide(text, secrets());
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
          headers:
            endpoint.token === undefined ? {} : { Authorization: `Bearer ${endpoint.token}` },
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
    change?: Change,
  ) =>
    Effect.flatMap(current.pipe(Effect.catch((error) => unreachable(app, error))), (used) =>
      use(used.client).pipe(
        Effect.catch((error) =>
          dropIfClosed(opened, opening, used, error).pipe(
            Effect.andThen(unreachable(app, error, change)),
          ),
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
        inputSchema: scrubbed(tool.inputSchema, secrets()),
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
    // A tool that doesn't say it only reads may change something: a lost answer leaves that unknown.
    const change: Change | undefined =
      tool.annotations?.readOnlyHint === true
        ? undefined
        : {
            tool: shown.name,
            keyed:
              tool.name === "change_patch" && typeof input.key === "string" && input.key !== "",
          };
    const result = yield* using(
      (mcp) => mcp.callTool({ tool, arguments: { ...input } }, { timeout: CALL_TIMEOUT }),
      change,
    );
    const texts = result.content.flatMap((part) =>
      part.type === "text" ? [scrub(part.text)] : [],
    );
    return {
      isError: result.isError === true,
      texts,
      skipped: result.content.length - texts.length,
      structured:
        result.structuredContent === undefined
          ? undefined
          : scrubbed(result.structuredContent, secrets()),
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
    tools: Effect.fn("PatchyApps.tools")(function* (app, maxAgeMs, generation) {
      return yield* (yield* find(app)).tools(maxAgeMs, generation);
    }),
    call: Effect.fn("PatchyApps.call")(function* (app, tool, input, generation) {
      return yield* (yield* find(app)).call(tool, input, generation);
    }),
  });
};
