// Patchy prototype: `make_assistant` (the default assistant makes another, in its conversation) and
// `propose_schedule` (any assistant asks for a schedule of its own, in its conversation). Each shows
// the app's own card (AssistantProposals.ts) and waits for the person's answer, so it works on every
// agent; nothing is made without it (AssistantMaker.ts). Registered beside `report` (PatchyMcpTools.ts).
import { OrchestratorMcpFailure, type ThreadId } from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeFromProposal, NOT_HERE, proposeSchedules, SCHEDULES_HERE } from "./AssistantMaker.ts";
import { MakeAssistantInput, ScheduleInput } from "./AssistantProposal.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import { assistantForThread, isDefaultConversation } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";

const callingThread = () => {
  const fiber = Fiber.getCurrent();
  return (fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext))
    ?.thread?.threadId;
};

/** `McpSchema.EnabledWhen`: only a session of the default assistant's conversation sees it. */
const onlyInDefaultConversation = (): boolean => isDefaultConversation(callingThread());

/** `McpSchema.EnabledWhen`: only a session of an assistant's own conversation (no run, no worker). */
const onlyInAnAssistantsConversation = (): boolean => {
  const threadId = callingThread();
  return threadId !== undefined && assistantForThread(threadId)?.threadId === threadId;
};

/** What either tool answers: whether it was made, and, when the person wrote instead, their words. */
const Outcome = Schema.Struct({
  made: Schema.Boolean,
  message: Schema.String,
  said: Schema.optionalKey(Schema.String),
});

const MakeAssistantTool = Tool.make("make_assistant", {
  description:
    "Make a new assistant for the person, from your proposal. The person sees it on a card in the app and presses Create or Not now; its schedules get a card of their own once it exists. This call waits for their answer, and nothing is made without it. Ask your questions first.",
  parameters: MakeAssistantInput,
  success: Outcome,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    // What the base's write rule reads of the calling thread.
    ThreadManagementService.ThreadManagementService,
    Assistants.Assistants,
    AssistantSchedules.AssistantSchedules,
    AssistantProposals.AssistantProposals,
  ],
})
  .annotate(Tool.Title, "Make another assistant, once the person approves")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyInDefaultConversation)
  // Claude Code defers MCP tools behind ToolSearch; the skill names this one, so it is loaded.
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

const ProposeScheduleTool = Tool.make("propose_schedule", {
  description:
    "Ask the person for a schedule of your own: when you run by yourself (a time of day on chosen days, or once) and what one run does. Use it whenever they ask you to do something regularly or at a set time. They see it on a card in the app and press Allow or Not now; this call waits for their answer, and nothing is scheduled without Allow.",
  parameters: Schema.Struct({
    schedules: Schema.Array(ScheduleInput).annotate({
      description: "One or more; an assistant has at most 5 schedules in all.",
    }),
  }),
  success: Outcome,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    Assistants.Assistants,
    AssistantSchedules.AssistantSchedules,
    AssistantProposals.AssistantProposals,
  ],
})
  .annotate(Tool.Title, "Give yourself a schedule, once the person allows it")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyInAnAssistantsConversation)
  .annotate(Tool.Meta, { "anthropic/alwaysLoad": true });

export const MakeAssistantToolkit = Toolkit.make(MakeAssistantTool, ProposeScheduleTool);

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/** The calling conversation's run now, whose end closes the card it asks; null when unknown. */
const askingRun = Effect.fn("PatchyMakeAssistantTool.askingRun")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  return yield* threads
    .getThreadRecords(threadId, ["runs"], {
      runStatuses: ThreadManagementService.ACTIVE_RUN_STATUSES,
    })
    .pipe(
      Effect.map((records) => ThreadManagementService.latestActiveRun(records)?.id ?? null),
      Effect.orElseSucceed(() => null),
    );
});

/** Proposes the assistant in `input` from the calling conversation, made only on the person's Create. */
export const handleMakeAssistant = Effect.fn("PatchyMakeAssistantTool.handleMakeAssistant")(
  function* (input: MakeAssistantInput) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return yield* refusal(NOT_HERE);
    const proposals = yield* AssistantProposals.AssistantProposals;
    return yield* makeFromProposal({
      threadId: scope.thread.threadId,
      runId: yield* askingRun(scope.thread.threadId),
      proposal: input,
      ask: proposals.ask,
    }).pipe(Effect.mapError((error) => refusal(error.message)));
  },
);

/** Asks the person for the calling assistant's own schedules, made only on Allow. */
export const handleProposeSchedule = Effect.fn("PatchyMakeAssistantTool.handleProposeSchedule")(
  function* (input: { readonly schedules: ReadonlyArray<typeof ScheduleInput.Type> }) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    if (scope.thread === undefined) return yield* refusal(SCHEDULES_HERE);
    const proposals = yield* AssistantProposals.AssistantProposals;
    return yield* proposeSchedules({
      threadId: scope.thread.threadId,
      runId: yield* askingRun(scope.thread.threadId),
      schedules: input.schedules,
      ask: proposals.ask,
    }).pipe(Effect.mapError((error) => refusal(error.message)));
  },
);
