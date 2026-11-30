// Patchy prototype: a new assistant as the default assistant proposes it through `make_assistant`
// (PatchyMakeAssistantTool.ts). Pure: the tool's input, the checks and limits it is held to, the
// approval the person reads and the IDENTITY.md it writes. Everything that is made comes from the
// one frozen plan the approval was rendered from, so what is shown is what is made.
import {
  AssistantName,
  type AssistantReachLevel,
  AssistantScheduleWhen,
  type ModelSelection,
  PATCHY_MCP_SERVER_NAME,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@patchy-desktop/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { defaultTitle } from "./AssistantRunRules.ts";

/** Every assistant counts, archived ones and the default included. */
export const MAX_ASSISTANTS = 12;
export const MAX_SCHEDULES = 5;
/** Sized for a person to read on one card, in code points. The name's is the RPC's own (60). */
const JOB_MAX = 400;
const NEVER_MAX = 300;
const QUIET_MAX = 200;
const INSTRUCTION_MAX = 500;
/**
 * The longest card shown, in UTF-16 units. The web client shows an approval's text whole up to
 * 100,000 units and 2,000 runs of characters it names rather than draws (`APPROVAL_TEXT_LIMIT` in
 * packages/client-runtime/src/state/threadRequests.ts); past them it hides the middle. Fields are
 * stripped of every such character and capped, so a card stays far inside both.
 */
export const CARD_MAX = 8_000;

/**
 * The tool's input, loosely typed so a wrong value gets a plain refusal from `normalizeProposal`
 * rather than a schema error.
 */
export const MakeAssistantInput = Schema.Struct({
  name: Schema.String.annotate({
    description: "Two or three words for what it does, e.g. Deal Watch. At most 60 characters.",
  }),
  job: Schema.String.annotate({
    description: `What it does, in a sentence or two, naming the patch it uses. At most ${JOB_MAX} characters.`,
  }),
  never: Schema.String.annotate({
    description: `What it must not do. At most ${NEVER_MAX} characters.`,
  }),
  quietWhen: Schema.String.annotate({
    description: `When it has nothing worth the person's time and says nothing. At most ${QUIET_MAX} characters.`,
  }),
  patchy: Schema.optionalKey(
    Schema.String.annotate({
      description:
        '"read": it can find, open and read the company\'s tools but not change anything (the usual choice); "all": it can also change them; "off": it doesn\'t use them. Off when left out.',
    }),
  ),
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "Other servers Patchy adds that it may use, by name, true for on; any left out is off. Patchy itself is `patchy`.",
  }),
  schedules: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        when: Schema.Struct({
          type: Schema.String.annotate({ description: '"fixed_time" or "once".' }),
          timeOfDay: Schema.optionalKey(
            Schema.String.annotate({ description: "fixed_time: HH:MM, this computer's time." }),
          ),
          weekdays: Schema.optionalKey(
            Schema.Array(Schema.Number).annotate({
              description: "fixed_time: 0 (Sunday) to 6 (Saturday); every day when left out.",
            }),
          ),
          runAt: Schema.optionalKey(
            Schema.String.annotate({
              description:
                "once: an ISO date and time to the minute, with an offset, in the future.",
            }),
          ),
        }),
        instruction: Schema.String.annotate({
          description: `What one run does, written to the new assistant. At most ${INSTRUCTION_MAX} characters.`,
        }),
      }),
    ),
  ).annotate({ description: "When it runs by itself; leave out for only when asked. At most 5." }),
});
export type MakeAssistantInput = typeof MakeAssistantInput.Type;

export interface ProposedSchedule {
  readonly when: AssistantScheduleWhen;
  readonly instruction: string;
  readonly title: string;
}

/** A proposal that passed every check that doesn't depend on what exists. */
export interface Proposal {
  readonly name: string;
  readonly job: string;
  readonly never: string;
  readonly quietWhen: string;
  /** What it may do with the company's tools in Patchy. */
  readonly patchy: AssistantReachLevel;
  /** Exactly the other servers switched on; every other server Patchy adds is off. Sorted. */
  readonly mcpServers: ReadonlyArray<string>;
  /** Every other server the input named, on or off, each of which must exist. Sorted. */
  readonly listedServers: ReadonlyArray<string>;
  readonly schedules: ReadonlyArray<ProposedSchedule>;
}

/** The agent, model and modes the new assistant's conversation and runs start with. */
export interface Launch {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  /** How the card names them. */
  readonly agentName: string;
  readonly modelName: string;
  /** Whether taking Patchy away also takes the `patchy` command from the agent's shell. */
  readonly shellFollowsReach: boolean;
}

/** Everything the card shows and the make uses, frozen before the person is asked. */
export interface Plan {
  readonly proposal: Proposal;
  readonly launch: Launch;
  /** Each schedule's first run, in epoch milliseconds, as the base's scheduler computes it. */
  readonly firstRuns: ReadonlyArray<number>;
}

/** What a proposal is checked against, read again when it is acted on. */
export interface ProposalFacts {
  readonly assistants: number;
  readonly servers: ReadonlyArray<string>;
  readonly now: number;
}

export type Checked<A> = { readonly ok: A } | { readonly refused: string };

const decodeName = Schema.decodeUnknownOption(AssistantName);
const decodeWhen = Schema.decodeUnknownOption(AssistantScheduleWhen);

/**
 * Characters a screen doesn't draw, which the web client names instead (its `UNDRAWN`, beside
 * `APPROVAL_TEXT_LIMIT`): controls, line and paragraph separators, format and direction marks,
 * zero-width and other default-ignorable characters.
 */
const UNDRAWN = /[\p{Cc}\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** Drawn as a blank or as nothing, outside that set: the Braille blank, Hangul fillers, private use. */
const BLANK = /[\u2800\u115F\u1160\u3164\uFFA0\p{Co}]/gu;

/**
 * Text as one paragraph a person can read whole: well formed (a lone surrogate becomes U+FFFD, as
 * the UTF-8 file would keep it), every run of whitespace one space, characters a screen doesn't draw
 * or draws as a blank dropped, and curly double quotes, which mark where each value starts and ends
 * on the card, made straight. What is kept is what is shown.
 */
export const asParagraph = (text: string) =>
  text
    .toWellFormed()
    .replaceAll(/[“”]/g, '"')
    .replaceAll(/\s+/gu, " ")
    .replaceAll(UNDRAWN, "")
    .replaceAll(BLANK, "")
    .replaceAll(/ {2,}/g, " ")
    .trim();

const textField = (label: string, value: string, max: number): Checked<string> => {
  const text = asParagraph(value);
  if (text === "") return { refused: `${label} is empty. Say it in a sentence.` };
  if (Array.from(text).length > max) {
    return { refused: `${label} is longer than ${max} characters. Say it more briefly.` };
  }
  return { ok: text };
};

const ISO_PARTS =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** Whether an ISO time is on the minute: no seconds but :00, and no fraction. */
const isOnTheMinute = (iso: string) => {
  const parts = ISO_PARTS.exec(iso);
  return parts !== null && (parts[6] === undefined || parts[6] === "00") && parts[7] === undefined;
};

/** Whether an ISO time names a real moment: a month that exists, a day in it, an hour before 24. */
const isRealTime = (iso: string) => {
  const parts = ISO_PARTS.exec(iso);
  if (parts === null) return false;
  const [year, month, day, hour, minute, second, , offsetHours, offsetMinutes] = parts
    .slice(1)
    .map((part) => (part === undefined ? 0 : Number(part)));
  const leap = year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month! - 1];
  return (
    days !== undefined &&
    day! >= 1 &&
    day! <= days &&
    hour! <= 23 &&
    minute! <= 59 &&
    second! <= 59 &&
    offsetHours! <= 14 &&
    offsetMinutes! <= 59
  );
};

const deepFreeze = <A>(value: A): A => {
  if (typeof value === "object" && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
};

const normalizeSchedule = (
  schedule: NonNullable<MakeAssistantInput["schedules"]>[number],
  index: number,
): Checked<ProposedSchedule> => {
  const which = `Schedule ${index + 1}`;
  const { type } = schedule.when;
  if (type !== "fixed_time" && type !== "once") {
    return {
      refused: `${which} is "${type}". A schedule is a time of day on chosen days (fixed_time) or once.`,
    };
  }
  const decoded = decodeWhen(
    type === "once"
      ? { type, runAt: schedule.when.runAt }
      : {
          type,
          timeOfDay: schedule.when.timeOfDay,
          ...(schedule.when.weekdays === undefined ? {} : { weekdays: schedule.when.weekdays }),
        },
  );
  if (
    Option.isSome(decoded) &&
    decoded.value.type === "once" &&
    isRealTime(decoded.value.runAt) &&
    !isOnTheMinute(decoded.value.runAt)
  ) {
    return { refused: `${which} is to the minute: leave out its seconds.` };
  }
  if (
    Option.isNone(decoded) ||
    (decoded.value.type === "once" && !isRealTime(decoded.value.runAt))
  ) {
    return {
      refused:
        type === "once"
          ? `${which} needs runAt: a real date and time with an offset, such as 2026-12-01T08:30:00+00:00.`
          : `${which} needs timeOfDay as HH:MM, and weekdays from 0 (Sunday) to 6 (Saturday).`,
    };
  }
  const when: AssistantScheduleWhen =
    decoded.value.type === "fixed_time"
      ? {
          type: "fixed_time",
          timeOfDay: decoded.value.timeOfDay,
          // Every day is stored as no days, as the schedule service reads it.
          ...(decoded.value.weekdays === undefined ||
          new Set(decoded.value.weekdays).size === 0 ||
          new Set(decoded.value.weekdays).size === 7
            ? {}
            : { weekdays: [...new Set(decoded.value.weekdays)].toSorted() }),
        }
      : decoded.value;
  const instruction = textField(`${which}'s instruction`, schedule.instruction, INSTRUCTION_MAX);
  if ("refused" in instruction) return instruction;
  return {
    ok: {
      when,
      instruction: instruction.ok,
      title: defaultTitle({ skillName: null, instruction: instruction.ok }),
    },
  };
};

const LEVELS: ReadonlyArray<AssistantReachLevel> = ["off", "read", "all"];

/**
 * Patchy's level from `patchy`, or from a `patchy` switch among the servers (on is everything), as an
 * older proposal says it; off when neither is given. Saying it both ways differently is refused.
 */
const patchyLevel = (input: MakeAssistantInput): Checked<AssistantReachLevel> => {
  const switches = Object.entries(input.mcpServers ?? {})
    .filter(([server]) => server.toLowerCase() === PATCHY_MCP_SERVER_NAME)
    .map(([, on]): AssistantReachLevel => (on ? "all" : "off"));
  const given = input.patchy?.trim().toLowerCase();
  if (given !== undefined && !LEVELS.some((level) => level === given)) {
    return { refused: `Patchy is "${input.patchy}". Say "read", "all" or "off".` };
  }
  const level = LEVELS.find((candidate) => candidate === given);
  if (level !== undefined && switches.some((other) => other !== level)) {
    return { refused: 'Patchy is said twice, differently. Say it once, as "patchy".' };
  }
  return { ok: level ?? switches[0] ?? "off" };
};

/** The checks that don't depend on what exists, and the frozen proposal they leave. */
export function normalizeProposal(input: MakeAssistantInput): Checked<Proposal> {
  const name = decodeName(asParagraph(input.name));
  if (Option.isNone(name)) {
    return { refused: "The name is 1 to 60 characters on one line." };
  }
  if (!/[\p{L}\p{N}]/u.test(name.value)) {
    return { refused: "The name needs at least one letter or digit." };
  }
  const job = textField("The job", input.job, JOB_MAX);
  if ("refused" in job) return job;
  const never = textField("What it must not do", input.never, NEVER_MAX);
  if ("refused" in never) return never;
  const quietWhen = textField("When it stays quiet", input.quietWhen, QUIET_MAX);
  if ("refused" in quietWhen) return quietWhen;
  const patchy = patchyLevel(input);
  if ("refused" in patchy) return patchy;
  const servers = Object.entries(input.mcpServers ?? {}).filter(
    ([server]) => server.toLowerCase() !== PATCHY_MCP_SERVER_NAME,
  );
  const given = input.schedules ?? [];
  if (given.length > MAX_SCHEDULES) {
    return {
      refused: `That is ${given.length} schedules; an assistant has at most ${MAX_SCHEDULES}.`,
    };
  }
  const schedules: Array<ProposedSchedule> = [];
  for (const [index, schedule] of given.entries()) {
    const checked = normalizeSchedule(schedule, index);
    if ("refused" in checked) return checked;
    schedules.push(checked.ok);
  }
  return {
    ok: deepFreeze({
      name: name.value,
      job: job.ok,
      never: never.ok,
      quietWhen: quietWhen.ok,
      patchy: patchy.ok,
      mcpServers: servers
        .filter(([, on]) => on)
        .map(([server]) => server)
        .toSorted(),
      listedServers: servers.map(([server]) => server).toSorted(),
      schedules,
    }),
  };
}

/**
 * The checks against what exists now: how many assistants there are, which servers Patchy adds,
 * and whether a once schedule's time is still ahead. Run before asking, and again when acting,
 * since any of them may change while the person reads.
 */
export function refusalFor(proposal: Proposal, facts: ProposalFacts): string | undefined {
  if (facts.assistants >= MAX_ASSISTANTS) {
    return `There are already ${facts.assistants} assistants, the most there can be. Delete one that is no longer needed, then ask again.`;
  }
  if (proposal.patchy !== "off" && !facts.servers.includes(PATCHY_MCP_SERVER_NAME)) {
    return "Patchy isn't connected in this app, so a new assistant can't use the company's tools. Propose it with Patchy off, or connect Patchy first.";
  }
  const unknown = proposal.listedServers.filter((name) => !facts.servers.includes(name));
  if (unknown.length > 0) {
    return `No server Patchy adds is called ${unknown.join(" or ")}. They are: ${facts.servers.join(", ") || "none"}.`;
  }
  for (const [index, schedule] of proposal.schedules.entries()) {
    if (schedule.when.type === "once" && Date.parse(schedule.when.runAt) <= facts.now) {
      return `Schedule ${index + 1}'s time has passed. Pick a time in the future.`;
    }
  }
  return undefined;
}

/** A plan frozen with everything it makes. */
export const freezePlan = (plan: Plan): Plan => deepFreeze(plan);

/** Everything a plan makes, as one string: an approval counts only for the plan it shows. */
export const planState = (plan: Plan): string =>
  JSON.stringify({
    name: plan.proposal.name,
    job: plan.proposal.job,
    never: plan.proposal.never,
    quietWhen: plan.proposal.quietWhen,
    patchy: plan.proposal.patchy,
    mcpServers: plan.proposal.mcpServers,
    schedules: plan.proposal.schedules,
    modelSelection: plan.launch.modelSelection,
    shellFollowsReach: plan.launch.shellFollowsReach,
    runtimeMode: plan.launch.runtimeMode,
    interactionMode: plan.launch.interactionMode,
    firstRuns: plan.firstRuns,
  });

/** The new assistant's IDENTITY.md: the three lines the person approved, under fixed headings. */
export const renderIdentity = (proposal: Proposal): string =>
  [
    `# ${proposal.name}`,
    "",
    "## Job",
    proposal.job,
    "",
    "## Never",
    proposal.never,
    "",
    "## Stay quiet when",
    proposal.quietWhen,
    "",
  ].join("\n");

const DAY_NAMES = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];

const listed = (items: ReadonlyArray<string>) =>
  items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/**
 * A moment as a full local date and time with its zone and UTC offset, e.g. Tuesday, 1 December
 * 2026 at 08:30 (Europe/Prague, UTC+01:00). The offset tells apart the two 02:30s of the night the
 * clocks go back.
 */
export function describeMoment(epochMs: number, timeZone: string): string {
  const at = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(epochMs);
  const offset = new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(epochMs)
    .find((part) => part.type === "timeZoneName")?.value;
  const utc = offset === undefined || offset === "GMT" ? "UTC+00:00" : offset.replace("GMT", "UTC");
  return `${at} (${timeZone}, ${utc})`;
}

/** How often a schedule runs, in words; a once schedule's moment is its first run. */
export function describeWhen(when: AssistantScheduleWhen): string {
  if (when.type === "once") return "Once";
  const [hours, minutes] = when.timeOfDay.split(":");
  const time = `${hours!.padStart(2, "0")}:${minutes}`;
  const days = when.weekdays ?? [];
  const key = days.join(",");
  const which =
    days.length === 0
      ? "Every day"
      : key === "1,2,3,4,5"
        ? "Weekdays"
        : key === "0,6"
          ? "Weekends"
          : listed(days.map((day) => DAY_NAMES[day]!));
  return `${which} at ${time}`;
}

const MODE_WORDS: Record<RuntimeMode, string> = {
  "approval-required": "Supervised: it asks before commands and file changes",
  "auto-accept-edits":
    "Auto-accept edits: it changes files without asking, and asks before other actions",
  auto: "Auto: its agent approves routine actions, and asks for others",
  "full-access": "Full access: it runs commands and changes files without asking",
};

/** The agent and model, the agent's name said once when the model's name already starts with it. */
const agentLine = (launch: Launch) =>
  launch.modelName.startsWith(launch.agentName)
    ? launch.modelName
    : `${launch.agentName}, ${launch.modelName}`;

/** Said under the reach line when the agent's shell keeps the signed-in `patchy` command. */
export const SHELL_KEEPS_PATCHY =
  "Its agent keeps the patchy command, so shell commands can still change company data.";

/** What the card says it may do with the company's tools, in plain words. */
export const PATCHY_REACH_WORDS: Record<AssistantReachLevel, string> = {
  off: "It doesn't use your company's tools.",
  read: "It can read your company's tools but not change anything.",
  all: "It can read and change your company's tools.",
};

/** A value on the card: one paragraph between curly quotes, so it can't pass for a label. */
const quoted = (value: string) => `“${value}”`;

/**
 * What the person approves: every part of the plan, from the plan itself, each value quoted after
 * its fixed label, ending with a reference unique to this asking so no two cards read the same.
 */
export function renderApproval(plan: Plan, reference: string, timeZone: string): string {
  const { proposal, launch } = plan;
  const servers = proposal.mcpServers;
  return [
    "Make this assistant?",
    "",
    `Name: ${quoted(proposal.name)}`,
    `Job: ${quoted(proposal.job)}`,
    `Never: ${quoted(proposal.never)}`,
    `Stays quiet when: ${quoted(proposal.quietWhen)}`,
    `Agent: ${agentLine(launch)}. ${MODE_WORDS[launch.runtimeMode]}.${
      launch.interactionMode === "plan" ? " It plans before it acts." : ""
    }`,
    PATCHY_REACH_WORDS[proposal.patchy],
    ...(proposal.patchy === "all" || launch.shellFollowsReach ? [] : [SHELL_KEEPS_PATCHY]),
    ...(servers.length === 0
      ? []
      : [`Of the other servers Patchy adds, it uses: ${listed(servers)}.`]),
    "Your own agent settings still apply to it.",
    ...(proposal.schedules.length === 0
      ? ["Schedules: none. It runs only when asked."]
      : proposal.schedules.flatMap((schedule, index) => [
          `Schedule ${index + 1}: ${describeWhen(schedule.when)}. First run: ${describeMoment(plan.firstRuns[index]!, timeZone)}.`,
          `  It does: ${quoted(schedule.instruction)}`,
        ])),
    `Reference: ${reference}`,
  ].join("\n");
}
