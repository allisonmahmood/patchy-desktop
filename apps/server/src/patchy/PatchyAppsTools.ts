// Patchy prototype: the apps door on the app's own MCP server: find, read and call a tool in the apps
// a conversation may use (PatchyApps.ts). Each handler decides from the live thread before and after
// every wait, refuses anything but an explicit allow, and lists and calls only as the sign-in the
// session was set up under (PatchyReach.boundGeneration). Registered in PatchyMcpTools.ts.
import {
  OrchestratorMcpFailure,
  PATCHY_APPS_TOOLS,
  type ProviderInstanceId,
  type ThreadId,
} from "@patchy-desktop/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, Prompt, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SettingsService from "../serverSettings.ts";
import { routeNow } from "./PatchyAgentTools.ts";
import { type PatchyConnection, readPatchyConnection } from "./PatchyConnection.ts";
import * as PatchyApps from "./PatchyApps.ts";
import * as PatchyAccount from "./PatchyAccount.ts";
import {
  boundGeneration,
  type DoorDecision,
  doorDecision,
  doorDecisionFor,
  isRead,
  type PatchyRoute,
} from "./PatchyReach.ts";

/** The most of a result handed to an agent at once; Patchy's own pages stay well under it. */
export const RESULT_MAX_BYTES = 40_000;
/** How old a listing may be to authorise a call under read-only reach. */
export const READ_ONLY_LISTING_MAX_AGE_MS = 30_000;
const SEARCH_LIMIT = 25;
const DESCRIPTION_MAX = 300;
const DESCRIBE_MAX = 10;

const callerThread = (): string | undefined => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread?.threadId;
};

/**
 * How the door reads a calling thread: its route live (the thread as the projection holds it now and
 * the settings now, decided as its sessions are, PatchyAgentTools.routeNow; a read that fails is
 * `off`), and the connection generation its session was set up under, which every call goes as.
 */
export class DoorRoutes extends Context.Service<
  DoorRoutes,
  {
    readonly routeOf: (
      threadId: ThreadId,
      providerInstanceId: ProviderInstanceId,
    ) => Effect.Effect<PatchyRoute>;
    readonly generationOf: (threadId: ThreadId) => Effect.Effect<number | undefined>;
  }
>()("patchy-desktop/patchy/PatchyAppsTools/DoorRoutes") {}

/**
 * Live routes over the projection and the settings, for a connection: the app's own as it is at each
 * call by default, so signing in or out reaches the door at once.
 */
export const makeDoorRoutes = Effect.fn("PatchyAppsTools.makeDoorRoutes")(function* (
  connection:
    | PatchyConnection
    | undefined
    | (() => PatchyConnection | undefined) = readPatchyConnection,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* SettingsService.ServerSettingsService;
  const connectionNow = () => (typeof connection === "function" ? connection() : connection);
  return DoorRoutes.of({
    routeOf: Effect.fn("DoorRoutes.routeOf")(function* (threadId, providerInstanceId) {
      return yield* Effect.all([projections.getThread(threadId), settings.getSettings]).pipe(
        Effect.map(([thread, current]) =>
          routeNow(current, { ...thread, providerInstanceId }, connectionNow()),
        ),
        Effect.orElseSucceed((): PatchyRoute => "off"),
      );
    }),
    generationOf: Effect.fn("DoorRoutes.generationOf")(function* (threadId) {
      return yield* Effect.sync(() => boundGeneration(threadId));
    }),
  });
});

export const layerDoorRoutes = Layer.effect(
  DoorRoutes,
  Effect.suspend(() => makeDoorRoutes()),
);

/** `McpSchema.EnabledWhen`: offered where the thread's last session setup goes through the door. */
const onlyWithApps = (): boolean => doorDecision(callerThread(), "patchy").kind === "allowed";

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

const AppRef = Schema.String.annotate({
  description: 'The app\'s id from apps_search, e.g. "patchy".',
});
const ToolRef = Schema.String.annotate({
  description: "The tool's name, as apps_search lists it.",
});

const SearchTool = Tool.make(PATCHY_APPS_TOOLS.search, {
  description:
    "Find tools in the apps you can use for the person. Patchy, their company's own tools (called patches: its pipeline, spend, reports and more), is one. Use it whenever they ask about their company's work or data. With no query it lists every tool you can use. Then apps_describe a tool to see what it takes, and apps_call it.",
  parameters: Schema.Struct({
    query: Schema.optionalKey(
      Schema.String.annotate({
        description: "Words for what you want to do; leave out to list all.",
      }),
    ),
    app: Schema.optionalKey(AppRef),
  }),
  success: Schema.Struct({
    apps: Schema.Array(
      Schema.Struct({
        app: Schema.String,
        name: Schema.String,
        access: Schema.Literals(["read only", "read and change"]),
      }),
    ),
    tools: Schema.Array(
      Schema.Struct({
        app: Schema.String,
        tool: Schema.String,
        description: Schema.String,
        changes: Schema.Boolean,
        takes: Schema.String,
      }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, PatchyApps.PatchyApps, DoorRoutes],
})
  .annotate(Tool.Title, "Find a tool in your apps")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, onlyWithApps)
  // Claude Code defers MCP tools behind ToolSearch; the door is how it reaches the apps at all.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const DescribeTool = Tool.make(PATCHY_APPS_TOOLS.describe, {
  description:
    "Read what tools in your apps take before you call them: each one's full description and the JSON its input must match. Up to 10 at once.",
  parameters: Schema.Struct({
    tools: Schema.Array(Schema.Struct({ app: AppRef, tool: ToolRef })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(DESCRIBE_MAX),
    ),
  }),
  success: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        app: Schema.String,
        tool: Schema.String,
        description: Schema.String,
        changes: Schema.Boolean,
        input: Schema.Unknown,
      }),
    ),
    missing: Schema.Array(
      Schema.Struct({ app: Schema.String, tool: Schema.String, why: Schema.String }),
    ),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext, PatchyApps.PatchyApps, DoorRoutes],
})
  .annotate(Tool.Title, "Read what a tool takes")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, onlyWithApps)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const CallTool = Tool.make(PATCHY_APPS_TOOLS.call, {
  description:
    "Run one of the tools in your apps, acting as the person, and get back what it answered. Its input is the JSON object apps_describe shows. A tool that changes something does so for real, as them.",
  parameters: Schema.Struct({
    app: AppRef,
    tool: ToolRef,
    input: Schema.Record(Schema.String, Schema.Unknown).annotate({
      description: "The tool's input, as apps_describe shows it. {} for none.",
    }),
  }),
  // The app's own words, handed on as text, not wrapped in another layer of JSON.
  success: Schema.String,
  toModelOutput: (text: string) => [Prompt.textPart({ text })],
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    // What the base's rule for a call that acts as the caller reads of the calling thread.
    ThreadManagementService.ThreadManagementService,
    PatchyApps.PatchyApps,
    DoorRoutes,
  ],
})
  .annotate(Tool.Title, "Run a tool in your apps")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, onlyWithApps)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const AppsToolkit = Toolkit.make(SearchTool, DescribeTool, CallTool);

/** A tool's input in a few words: its fields, `?` after an optional one. */
export const takes = (inputSchema: unknown): string => {
  const schema = typeof inputSchema === "object" && inputSchema !== null ? inputSchema : {};
  const properties =
    "properties" in schema && typeof schema.properties === "object" && schema.properties !== null
      ? Object.keys(schema.properties)
      : [];
  const required = new Set(
    "required" in schema && Array.isArray(schema.required) ? schema.required : [],
  );
  return properties.map((name) => (required.has(name) ? name : `${name}?`)).join(", ");
};

const clip = (text: string, max: number) =>
  Array.from(text).length <= max
    ? text
    : `${Array.from(text)
        .slice(0, max - 1)
        .join("")}…`;

const score = (tool: PatchyApps.AppTool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const words = `${tool.title ?? ""} ${tool.description ?? ""}`.toLowerCase();
  return terms.reduce(
    (total, term) =>
      total + (term === name ? 100 : name.includes(term) ? 3 : words.includes(term) ? 1 : 0),
    0,
  );
};

/** The calling thread and its session's agent, or a refusal: the door answers only an agent. */
const caller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* refusal(
      "The apps door answers only an agent working in one of this app's conversations.",
    );
  }
  return scope.thread;
});

/** The caller's route read live, now. */
const routeNowFor = Effect.fn("PatchyAppsTools.routeNowFor")(function* (who: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
}) {
  const routes = yield* DoorRoutes;
  return yield* routes.routeOf(who.threadId, who.providerInstanceId);
});

/** The connection generation the caller's session was set up under; none refuses the call. */
const generationFor = Effect.fn("PatchyAppsTools.generationFor")(function* (who: {
  readonly threadId: ThreadId;
}) {
  const routes = yield* DoorRoutes;
  const generation = yield* routes.generationOf(who.threadId);
  return generation === undefined ? yield* refusal(PatchyAccount.ACCOUNT_CHANGED) : generation;
});

const levelOf = (decision: DoorDecision) =>
  decision.kind === "allowed" ? decision.level : undefined;

const noApp = (app: string, route: PatchyRoute, apps: ReadonlyArray<PatchyApps.App>) => {
  const names = apps.filter((entry) => levelOf(doorDecisionFor(route, entry.app)) !== undefined);
  return `There's no app called "${app}" you can use here. ${names.length === 0 ? "There are none." : `The apps are: ${names.map((entry) => entry.app).join(", ")}.`}`;
};

/** The listing an app's tools are judged from: fresh under read-only, the cache's otherwise. */
const listingFor = Effect.fn("PatchyAppsTools.listingFor")(function* (
  app: string,
  level: "read" | "all",
  generation: number,
) {
  const service = yield* PatchyApps.PatchyApps;
  return yield* service.tools(
    app,
    level === "read" ? READ_ONLY_LISTING_MAX_AGE_MS : PatchyApps.LISTING_MAX_AGE_MS,
    generation,
  );
});

/** Lists the tools within the calling thread's reach, best matches first. */
export const handleSearch = Effect.fn("PatchyAppsTools.handleSearch")(function* (input: {
  readonly query?: string;
  readonly app?: string;
}) {
  const who = yield* caller;
  const service = yield* PatchyApps.PatchyApps;
  const generation = yield* generationFor(who);
  const before = yield* routeNowFor(who);
  const apps = service.apps.flatMap((app) => {
    const level = levelOf(doorDecisionFor(before, app.app));
    return level === undefined || (input.app !== undefined && app.app !== input.app)
      ? []
      : [{ app, level }];
  });
  const listings = yield* Effect.forEach(apps, ({ app, level }) =>
    Effect.map(listingFor(app.app, level, generation), (listing) => ({ app, listing })),
  ).pipe(Effect.mapError((error) => refusal(error.message)));
  // Decided again after the wait: what changed meanwhile only ever narrows what is listed.
  const after = yield* routeNowFor(who);
  const terms = (input.query ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean);
  const kept = listings.flatMap(({ app, listing }) => {
    const level = levelOf(doorDecisionFor(after, app.app));
    return level === undefined ? [] : [{ app, level, listing }];
  });
  const ranked = kept
    .flatMap(({ app, listing }) =>
      listing.tools
        .filter((tool) => levelOf(doorDecisionFor(after, app.app, tool)) !== undefined)
        .map((tool) => ({ app: app.app, tool })),
    )
    .map((entry, index) => ({ ...entry, index, score: score(entry.tool, terms) }))
    .toSorted((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, SEARCH_LIMIT);
  return {
    apps: kept.map(({ app, level }) => ({
      app: app.app,
      name: app.name,
      access: level === "all" ? ("read and change" as const) : ("read only" as const),
    })),
    tools: ranked.map(({ app, tool }) => ({
      app,
      tool: tool.name,
      description: clip(tool.description ?? tool.title ?? "", DESCRIPTION_MAX),
      changes: !isRead(tool),
      takes: takes(tool.inputSchema),
    })),
  };
});

type Authorized = { readonly tool: PatchyApps.AppTool } | { readonly refused: string };

/**
 * Finds a tool the caller may use now. The route is read before the listing is fetched and again
 * after; only an explicit allow on the second counts, and under read-only only against a listing
 * fetched in the last 30 seconds (fetched again once if the one in hand is older).
 */
const authorize = Effect.fn("PatchyAppsTools.authorize")(function* (
  who: { readonly threadId: ThreadId; readonly providerInstanceId: ProviderInstanceId },
  app: string,
  name: string,
  generation: number,
) {
  const service = yield* PatchyApps.PatchyApps;
  for (const attempt of [1, 2]) {
    const before = yield* routeNowFor(who);
    const level = levelOf(doorDecisionFor(before, app));
    if (level === undefined)
      return { refused: noApp(app, before, service.apps) } satisfies Authorized;
    const listing = yield* listingFor(app, attempt === 1 ? level : "read", generation);
    const after = yield* routeNowFor(who);
    const tool = listing.tools.find((entry) => entry.name === name);
    if (tool === undefined) {
      if (levelOf(doorDecisionFor(after, app)) === undefined) {
        return { refused: noApp(app, after, service.apps) } satisfies Authorized;
      }
      const usable = listing.tools.filter(
        (entry) => levelOf(doorDecisionFor(after, app, entry)) !== undefined,
      );
      const label = service.apps.find((entry) => entry.app === app)?.name.split(",")[0] ?? app;
      return {
        refused: `${label} has no tool called "${name}". Its tools you can use are: ${usable.map((entry) => entry.name).join(", ")}.`,
      } satisfies Authorized;
    }
    const decision = doorDecisionFor(after, app, tool);
    if (decision.kind === "refused") return { refused: decision.message } satisfies Authorized;
    if (decision.kind !== "allowed") {
      return { refused: noApp(app, after, service.apps) } satisfies Authorized;
    }
    const age = (yield* Clock.currentTimeMillis) - listing.fetchedAt;
    if (decision.level === "all" || age <= READ_ONLY_LISTING_MAX_AGE_MS) {
      return { tool } satisfies Authorized;
    }
  }
  return {
    refused:
      "Patchy's tools couldn't be checked just now, so nothing was run. Try again in a moment.",
  } satisfies Authorized;
});

/** Each tool's full description and input schema, or why it isn't there. */
export const handleDescribe = Effect.fn("PatchyAppsTools.handleDescribe")(function* (input: {
  readonly tools: ReadonlyArray<{ readonly app: string; readonly tool: string }>;
}) {
  const who = yield* caller;
  const generation = yield* generationFor(who);
  const looked = yield* Effect.forEach(input.tools, (ref) =>
    Effect.map(authorize(who, ref.app, ref.tool, generation), (found) => ({ ref, found })),
  ).pipe(Effect.mapError((error) => refusal(error.message)));
  return {
    tools: looked.flatMap(({ ref, found }) =>
      "tool" in found
        ? [
            {
              app: ref.app,
              tool: found.tool.name,
              description: found.tool.description ?? found.tool.title ?? "",
              changes: !isRead(found.tool),
              input: found.tool.inputSchema,
            },
          ]
        : [],
    ),
    missing: looked.flatMap(({ ref, found }) =>
      "refused" in found ? [{ app: ref.app, tool: ref.tool, why: found.refused }] : [],
    ),
  };
});

const encoder = new TextEncoder();

/**
 * Runs a tool the caller may use now and hands back the app's own text. A change below full reach,
 * or anything the live decision doesn't explicitly allow, is refused before anything is sent; a
 * result too large to hand over is refused in plain words.
 */
export const handleCall = Effect.fn("PatchyAppsTools.handleCall")(function* (input: {
  readonly app: string;
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
}) {
  const who = yield* caller;
  const service = yield* PatchyApps.PatchyApps;
  const generation = yield* generationFor(who);
  const found = yield* authorize(who, input.app, input.tool, generation).pipe(
    Effect.mapError((error) => refusal(error.message)),
  );
  if ("refused" in found) return yield* refusal(found.refused);
  const result = yield* service
    .call(input.app, found.tool, input.input, generation)
    .pipe(Effect.mapError((error) => refusal(error.message)));
  const text = [
    ...result.texts,
    ...(result.skipped === 0
      ? []
      : [`(${result.skipped} part${result.skipped === 1 ? "" : "s"} that weren't text left out.)`]),
  ].join("\n");
  const size = encoder.encode(text).length;
  if (size > RESULT_MAX_BYTES) {
    return yield* refusal(
      `${input.tool} answered with ${Math.ceil(size / 1000)} KB, more than the ${RESULT_MAX_BYTES / 1000} KB handed over at once. Ask for less: a narrower search, a filter, or fewer rows.`,
    );
  }
  if (result.isError) {
    return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: text });
  }
  return text;
});
