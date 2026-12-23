import { AgentFeedbackKind, AgentFeedbackTrace } from "@patchy-desktop/contracts/agentFeedback";
import { resolvePatchyDesktopMcpToolId } from "@patchy-desktop/shared/patchyDesktopMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "Patchy tool name, `patchy-desktop` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `pd_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in Patchy under Settings > Maintenance, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `patchy-desktop feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `patchy-desktop feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "patchy-desktop feedback cli";

/** Listed `patchy-desktop` command paths a report may name. */
const PATCHY_DESKTOP_CLI_COMMANDS: ReadonlyArray<string> = [
  "patchy-desktop",
  "patchy-desktop help",
  "patchy-desktop serve",
  "patchy-desktop app",
  "patchy-desktop pair",
  "patchy-desktop auth",
  "patchy-desktop auth connect-device",
  "patchy-desktop auth connect-device approve",
  "patchy-desktop auth connect-device list",
  "patchy-desktop auth connect-device revoke",
  "patchy-desktop auth pairing",
  "patchy-desktop auth pairing create",
  "patchy-desktop auth pairing list",
  "patchy-desktop auth pairing revoke",
  "patchy-desktop auth session",
  "patchy-desktop auth session issue",
  "patchy-desktop auth session list",
  "patchy-desktop auth session revoke",
  "patchy-desktop environment",
  "patchy-desktop environment name",
  "patchy-desktop environment link",
  "patchy-desktop environment list",
  "patchy-desktop environment unlink",
  "patchy-desktop mcp",
  "patchy-desktop mcp url",
  "patchy-desktop mcp tools",
  "patchy-desktop mcp call",
  "patchy-desktop browser",
  "patchy-desktop browser open",
  "patchy-desktop browser setup",
  "patchy-desktop project",
  "patchy-desktop project add",
  "patchy-desktop project remove",
  "patchy-desktop project rename",
  "patchy-desktop thread",
  "patchy-desktop thread list",
  "patchy-desktop thread start",
  "patchy-desktop thread send",
  "patchy-desktop thread show",
  "patchy-desktop thread configure",
  "patchy-desktop usage",
  "patchy-desktop usage limits",
  "patchy-desktop usage tokens",
  "patchy-desktop usage cost",
  "patchy-desktop feedback",
  "patchy-desktop feedback list",
  "patchy-desktop workflow",
  "patchy-desktop workflow start",
  "patchy-desktop workflow list",
  "patchy-desktop workflow show",
  "patchy-desktop workflow resume",
  "patchy-desktop workflow cancel",
  "patchy-desktop workflow signal",
  "patchy-desktop workflow withdraw",
  "patchy-desktop workflow questions",
  "patchy-desktop workflow hooks",
  "patchy-desktop workflow store",
  "patchy-desktop workflow store list",
  "patchy-desktop workflow store set",
  "patchy-desktop workflow store delete",
  "patchy-desktop up",
  "patchy-desktop status",
  "patchy-desktop service",
  "patchy-desktop service install",
  "patchy-desktop service restart",
  "patchy-desktop service uninstall",
  "patchy-desktop service status",
  "patchy-desktop service protect",
  "patchy-desktop update",
  "patchy-desktop install",
  "patchy-desktop uninstall",
  "patchy-desktop theme",
  "patchy-desktop theme set",
  "patchy-desktop theme clear",
  "patchy-desktop theme show",
  "patchy-desktop trace",
  "patchy-desktop trace summary",
  "patchy-desktop doctor",
  "patchy-desktop policy",
  "patchy-desktop policy show",
  "patchy-desktop policy check",
  "patchy-desktop policy templates",
  "patchy-desktop policy settings",
  "patchy-desktop policy sign",
  "patchy-desktop triage",
  "patchy-desktop connect",
  "patchy-desktop connect link",
  "patchy-desktop connect login",
  "patchy-desktop connect logout",
  "patchy-desktop connect publish",
  "patchy-desktop connect request",
  "patchy-desktop connect request status",
  "patchy-desktop connect request cancel",
  "patchy-desktop connect status",
  "patchy-desktop connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `patchy-desktop-direct` for Patchy tools it keeps out of Code Mode.
const PATCHY_DESKTOP_PREFIX =
  /^(?:mcp[-_]{1,2})?patchy[-_]?desktop(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered Patchy tool however a provider prefixed it, else undefined. */
export const resolvePatchyDesktopToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolvePatchyDesktopMcpToolId(name) ?? name.replace(PATCHY_DESKTOP_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `pd-<thread>_`, underscores and all: the longest name wins.
  if (!/^pd-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a Patchy tool, a `patchy-desktop` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (PATCHY_DESKTOP_CLI_COMMANDS.includes(subject)) return subject;
  return resolvePatchyDesktopToolName(subject, toolNames) ?? "general";
};
