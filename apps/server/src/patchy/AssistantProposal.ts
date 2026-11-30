// Patchy prototype: a new assistant as the default assistant proposes it through `make_assistant`
// (PatchyMakeAssistantTool.ts). Pure: the tool's input, the checks and limits it is held to, the
// approval the person reads and the IDENTITY.md it writes. Everything that is made comes from the
// one normalized proposal the approval was rendered from, so what is shown is what is made.
import {
  AssistantName,
  AssistantScheduleWhen,
  PATCHY_MCP_SERVER_NAME,
} from "@patchy-desktop/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { defaultTitle } from "./AssistantRunRules.ts";

/** Every assistant counts, archived ones and the default included. */
export const MAX_ASSISTANTS = 12;
export const MAX_SCHEDULES = 5;
const JOB_MAX = 1000;
const LINE_MAX = 600;
const INSTRUCTION_MAX = 4000;

/**
 * The tool's input, loosely typed so a wrong value gets a plain refusal from `normalizeProposal`
 * rather than a schema error.
 */
export const MakeAssistantInput = Schema.Struct({
  name: Schema.String.annotate({
    description: "Two or three words for what it does, e.g. Deal Watch. At most 60 characters.",
  }),
  job: Schema.String.annotate({
    description: "What it does, in a sentence or two, naming the patch or tool it uses.",
  }),
  never: Schema.String.annotate({ description: "What it must not do." }),
  quietWhen: Schema.String.annotate({
    description: "When it has nothing worth the person's time and says nothing.",
  }),
  mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description: `Servers it reaches, by name, true for on. Any server left out is off. Patchy's is "${PATCHY_MCP_SERVER_NAME}".`,
  }),
  skills: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description: "Skills it may use, by name, true for on. Any skill left out is off.",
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
              description: "once: an ISO date and time with an offset, in the future.",
            }),
          ),
        }),
        instruction: Schema.String.annotate({
          description:
            "What one run does, written to the new assistant. Each run starts fresh and ends by reporting.",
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

/** A proposal that passed every check that doesn't depend on what exists. Frozen, deeply. */
export interface Proposal {
  readonly name: string;
  readonly job: string;
  readonly never: string;
  readonly quietWhen: string;
  /** Exactly the names switched on; everything else is off. Sorted. */
  readonly mcpServers: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  /** Every name the input listed, on or off, each of which must exist. Sorted. */
  readonly listedServers: ReadonlyArray<string>;
  readonly listedSkills: ReadonlyArray<string>;
  readonly schedules: ReadonlyArray<ProposedSchedule>;
}

/** What a proposal is checked against, read again when it is acted on. */
export interface ProposalFacts {
  readonly assistants: number;
  readonly servers: ReadonlyArray<string>;
  readonly skills: ReadonlyArray<string>;
  readonly now: number;
}

export type Checked<A> = { readonly ok: A } | { readonly refused: string };

const decodeName = Schema.decodeUnknownOption(AssistantName);
const decodeWhen = Schema.decodeUnknownOption(AssistantScheduleWhen);

/** Line breaks and tabs are text; any other control character is refused, never dropped. */
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const hasControl = (text: string) => CONTROL.test(text.replaceAll(/[\n\t]/g, ""));

const textField = (label: string, value: string, max: number): Checked<string> => {
  const text = value.trim();
  if (text === "") return { refused: `${label} is empty. Say it in a sentence.` };
  if (Array.from(text).length > max) {
    return { refused: `${label} is longer than ${max} characters. Say it in a sentence or two.` };
  }
  if (hasControl(text)) return { refused: `${label} has a control character in it.` };
  return { ok: text };
};

const switchedOn = (record: Readonly<Record<string, boolean>> | undefined) =>
  Object.entries(record ?? {})
    .filter(([, on]) => on)
    .map(([name]) => name)
    .toSorted();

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
  if (Option.isNone(decoded)) {
    return {
      refused:
        type === "once"
          ? `${which} needs runAt: an ISO date and time with an offset, such as 2026-12-01T08:30:00+00:00.`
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

/** The checks that don't depend on what exists, and the frozen proposal they leave. */
export function normalizeProposal(input: MakeAssistantInput): Checked<Proposal> {
  const name = decodeName(input.name);
  if (Option.isNone(name)) {
    return { refused: "The name is 1 to 60 characters on one line, without control characters." };
  }
  const job = textField("The job", input.job, JOB_MAX);
  if ("refused" in job) return job;
  const never = textField("What it must not do", input.never, LINE_MAX);
  if ("refused" in never) return never;
  const quietWhen = textField("When it stays quiet", input.quietWhen, LINE_MAX);
  if ("refused" in quietWhen) return quietWhen;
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
      mcpServers: switchedOn(input.mcpServers),
      skills: switchedOn(input.skills),
      listedServers: Object.keys(input.mcpServers ?? {}).toSorted(),
      listedSkills: Object.keys(input.skills ?? {}).toSorted(),
      schedules,
    }),
  };
}

const unknownNames = (listed: ReadonlyArray<string>, known: ReadonlyArray<string>) =>
  listed.filter((name) => !known.includes(name));

/**
 * The checks against what exists now: how many assistants there are, which servers and skills
 * there are, and whether a once schedule's time is still ahead. Run before asking, and again when
 * acting, since any of them may change while the person reads.
 */
export function refusalFor(proposal: Proposal, facts: ProposalFacts): string | undefined {
  if (facts.assistants >= MAX_ASSISTANTS) {
    return `There are already ${facts.assistants} assistants, the most there can be. Delete one that is no longer needed, then ask again.`;
  }
  const servers = unknownNames(proposal.listedServers, facts.servers);
  if (servers.length > 0) {
    return `No server is called ${servers.join(" or ")}. The servers are: ${facts.servers.join(", ") || "none"}.`;
  }
  const skills = unknownNames(proposal.listedSkills, facts.skills);
  if (skills.length > 0) {
    return `No skill is called ${skills.join(" or ")}. The skills are: ${facts.skills.join(", ") || "none"}.`;
  }
  for (const [index, schedule] of proposal.schedules.entries()) {
    if (schedule.when.type === "once" && Date.parse(schedule.when.runAt) <= facts.now) {
      return `Schedule ${index + 1}'s time has passed. Pick a time in the future.`;
    }
  }
  return undefined;
}

/** Everything a proposal makes, as one string: an approval counts only for the proposal it shows. */
export const proposalState = (proposal: Proposal): string =>
  JSON.stringify({
    name: proposal.name,
    job: proposal.job,
    never: proposal.never,
    quietWhen: proposal.quietWhen,
    mcpServers: proposal.mcpServers,
    skills: proposal.skills,
    schedules: proposal.schedules,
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

/** When a schedule runs, in words, read in `timeZone` as the schedule service reads it. */
export function describeWhen(when: AssistantScheduleWhen, timeZone: string): string {
  if (when.type === "once") {
    const at = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(Date.parse(when.runAt));
    return `Once, on ${at} (${timeZone})`;
  }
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
  return `${which} at ${time} (${timeZone})`;
}

const reachLine = (proposal: Proposal) => {
  const servers = proposal.mcpServers.map((name) =>
    name === PATCHY_MCP_SERVER_NAME ? "Patchy (your company's tools)" : name,
  );
  const skills = proposal.skills.map((name) => `the ${name} skill`);
  const all = [...servers, ...skills];
  return all.length === 0 ? "Nothing." : `${listed(all)}. Nothing else.`;
};

/** What the person approves: every field the proposal makes, rendered from the proposal itself. */
export function renderApproval(proposal: Proposal, timeZone: string): string {
  const runs =
    proposal.schedules.length === 0
      ? ["Runs: only when asked."]
      : proposal.schedules.length === 1
        ? [
            `Runs: ${describeWhen(proposal.schedules[0]!.when, timeZone)}, to: ${proposal.schedules[0]!.instruction}`,
          ]
        : [
            "Runs:",
            ...proposal.schedules.map(
              (schedule) =>
                `- ${describeWhen(schedule.when, timeZone)}, to: ${schedule.instruction}`,
            ),
          ];
  return [
    "Make this assistant?",
    "",
    `Name: ${proposal.name}`,
    `Job: ${proposal.job}`,
    `Never: ${proposal.never}`,
    `Stays quiet when: ${proposal.quietWhen}`,
    `Reaches: ${reachLine(proposal)}`,
    ...runs,
  ].join("\n");
}
