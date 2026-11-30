// Patchy prototype: the apps door on the app's own MCP server, which every agent it reaches gets: find
// a tool in the apps a conversation may use, read what one takes, call one. Behind it is Patchy
// (PatchyApps.ts). Every listing and call passes PatchyReach.doorDecision for the thread the
// session's credential names, never one the call names. Registered in PatchyMcpTools.ts.
import { OrchestratorMcpFailure, PATCHY_APPS_TOOLS } from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Prompt, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PatchyApps from "./PatchyApps.ts";
import { doorDecision, isRead } from "./PatchyReach.ts";

/** The most of a result handed to an agent at once; Patchy's own pages stay well under it. */
export const RESULT_MAX_BYTES = 40_000;
const SEARCH_LIMIT = 25;
const DESCRIPTION_MAX = 300;
const DESCRIBE_MAX = 10;

const callerThread = (): string | undefined => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return scope?.thread?.threadId;
};

/** `McpSchema.EnabledWhen`: the door is offered only where something is behind it for the thread. */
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
  dependencies: [McpInvocationContext.McpInvocationContext, PatchyApps.PatchyApps],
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
  dependencies: [McpInvocationContext.McpInvocationContext, PatchyApps.PatchyApps],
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

const score = (tool: McpSchema.Tool, terms: ReadonlyArray<string>) => {
  const name = tool.name.toLowerCase();
  const words = `${tool.title ?? ""} ${tool.description ?? ""}`.toLowerCase();
  return terms.reduce(
    (total, term) =>
      total + (term === name ? 100 : name.includes(term) ? 3 : words.includes(term) ? 1 : 0),
    0,
  );
};

/** The calling thread, or a refusal: the door answers only an agent's own session. */
const caller = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* refusal(
      "The apps door answers only an agent working in one of this app's conversations.",
    );
  }
  return scope.thread.threadId;
});

/** The apps a thread may use through the door, each with its level. */
const reachable = (threadId: string, apps: ReadonlyArray<PatchyApps.App>) =>
  apps.flatMap((app) => {
    const decision = doorDecision(threadId, app.app);
    return decision.kind === "allowed" ? [{ ...app, level: decision.level }] : [];
  });

/** Lists the tools within the calling thread's reach, best matches first. */
export const handleSearch = Effect.fn("PatchyAppsTools.handleSearch")(function* (input: {
  readonly query?: string;
  readonly app?: string;
}) {
  const threadId = yield* caller;
  const service = yield* PatchyApps.PatchyApps;
  const apps = reachable(threadId, service.apps).filter(
    (app) => input.app === undefined || app.app === input.app,
  );
  const terms = (input.query ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter(Boolean);
  const found = yield* Effect.forEach(apps, (app) =>
    service
      .tools(app.app)
      .pipe(
        Effect.map((tools) =>
          tools
            .filter((tool) => doorDecision(threadId, app.app, tool).kind === "allowed")
            .map((tool) => ({ app: app.app, tool })),
        ),
      ),
  ).pipe(Effect.mapError((error) => refusal(error.message)));
  const ranked = found
    .flat()
    .map((entry, index) => ({ ...entry, index, score: score(entry.tool, terms) }))
    .toSorted((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, SEARCH_LIMIT);
  return {
    apps: apps.map((app) => ({
      app: app.app,
      name: app.name,
      access: app.level === "all" ? ("read and change" as const) : ("read only" as const),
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

/** Finds a tool the thread may use, or says why not in words the agent can pass on. */
const lookUp = Effect.fn("PatchyAppsTools.lookUp")(function* (
  threadId: string,
  app: string,
  name: string,
) {
  const service = yield* PatchyApps.PatchyApps;
  const known = service.apps.find((entry) => entry.app === app);
  if (known === undefined || doorDecision(threadId, app).kind !== "allowed") {
    const names = reachable(threadId, service.apps).map((entry) => entry.app);
    return {
      missing: `There's no app called "${app}" you can use here. ${names.length === 0 ? "There are none." : `The apps are: ${names.join(", ")}.`}`,
    } as const;
  }
  const tools = yield* service.tools(app);
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) {
    const usable = tools
      .filter((entry) => doorDecision(threadId, app, entry).kind === "allowed")
      .map((entry) => entry.name);
    return {
      missing: `${known.name.split(",")[0]} has no tool called "${name}". Its tools you can use are: ${usable.join(", ")}.`,
    } as const;
  }
  const decision = doorDecision(threadId, app, tool);
  return decision.kind === "refused" ? ({ missing: decision.message } as const) : { tool };
});

/** Each tool's full description and input schema, or why it isn't there. */
export const handleDescribe = Effect.fn("PatchyAppsTools.handleDescribe")(function* (input: {
  readonly tools: ReadonlyArray<{ readonly app: string; readonly tool: string }>;
}) {
  const threadId = yield* caller;
  const looked = yield* Effect.forEach(input.tools, (ref) =>
    Effect.map(lookUp(threadId, ref.app, ref.tool), (found) => ({ ref, found })),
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
      "missing" in found ? [{ app: ref.app, tool: ref.tool, why: found.missing }] : [],
    ),
  };
});

const encoder = new TextEncoder();

/**
 * Runs a tool the thread may use and hands back the app's own text. A change below full reach is
 * refused before anything is sent; a result too large to hand over is refused in plain words.
 */
export const handleCall = Effect.fn("PatchyAppsTools.handleCall")(function* (input: {
  readonly app: string;
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
}) {
  const threadId = yield* caller;
  const service = yield* PatchyApps.PatchyApps;
  const found = yield* lookUp(threadId, input.app, input.tool).pipe(
    Effect.mapError((error) => refusal(error.message)),
  );
  if ("missing" in found) return yield* refusal(found.missing);
  const result = yield* service
    .call(input.app, found.tool, input.input)
    .pipe(Effect.mapError((error) => refusal(error.message)));
  const parts = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  const skipped = result.content.length - parts.length;
  const text = [
    ...parts,
    ...(skipped === 0
      ? []
      : [`(${skipped} part${skipped === 1 ? "" : "s"} that weren't text left out.)`]),
  ].join("\n");
  const size = encoder.encode(text).length;
  if (size > RESULT_MAX_BYTES) {
    return yield* refusal(
      `${input.tool} answered with ${Math.ceil(size / 1000)} KB, more than the ${RESULT_MAX_BYTES / 1000} KB handed over at once. Ask for less: a narrower search, a filter, or fewer rows.`,
    );
  }
  if (result.isError === true) {
    return yield* new OrchestratorMcpFailure({ code: "invalid_request", message: text });
  }
  return text;
});
