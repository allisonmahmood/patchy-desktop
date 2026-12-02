// @effect-diagnostics nodeBuiltinImport:off - a temporary home on disk, read as the person would.
// Making another assistant from the default assistant's proposal: the real assistants service over a
// real database and real folders, the base's services it calls as small stand-ins, and the schedules
// service as a recording stand-in (its own suite covers what a schedule does once made).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type AssistantSchedule,
  type CreateAssistantScheduleInput,
  DEFAULT_SERVER_SETTINGS,
  type ModelSelection,
  PatchyAssistantError,
  type ProjectId,
  type ProviderInteractionMode,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerSettings,
  ThreadId,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";
import * as IdAllocator from "@patchy-desktop/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@patchy-desktop/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema } from "effect/ai";

import * as ServerConfig from "../config.ts";
import * as McpClientInput from "../mcp/McpClientInput.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { localTimeZone } from "./AssistantContext.ts";
import { type Ask, makeFromProposal, ONE_AT_A_TIME } from "./AssistantMaker.ts";
import {
  CARD_MAX,
  describeMoment,
  freezePlan,
  type MakeAssistantInput,
  normalizeProposal,
  planState,
  refusalFor,
  SHELL_KEEPS_PATCHY,
  renderApproval,
  renderIdentity,
} from "./AssistantProposal.ts";
import { clearRunThreads, setRunThreads } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { DEFAULT_ASSISTANT_SKILLS } from "./AssistantSkillSeeds.ts";
import { askThePerson, MakeAssistantToolkit } from "./PatchyMakeAssistantTool.ts";

const NOW = Date.parse("2026-11-30T10:00:00Z");
// The zone the base's scheduler reads a time of day in, so the card's times match what it computes.
const ZONE = localTimeZone();
const HAIKU: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
};
/** What the web client names rather than draws (its `UNDRAWN`). */
const UNDRAWN = /[\0-\x08\x0B-\x1F\x7F-\x9F\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

const server = (enabled = true) => ({
  enabled,
  transport: { type: "stdio" as const, command: "server", args: [], env: [] },
});

interface FakeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  modelSelection: ModelSelection | undefined;
  readonly runtimeMode: RuntimeMode | undefined;
  readonly interactionMode: ProviderInteractionMode | undefined;
  toolOverrides: ThreadToolOverrides | undefined;
  archivedAt: string | null;
  deletedAt: string | null;
}

/** When a schedule would next run, from the test clock, as the base's scheduler computes it. */
const nextRunOf = (when: AssistantSchedule["when"]) =>
  Effect.map(DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone), (now) => {
    const next = nextScheduledRunAt(when, now);
    return next === null ? null : DateTime.toEpochMillis(next);
  });

/** One home: the database, the folders, and the base's state as small stand-ins. */
const makeWorld = Effect.gen(function* () {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-maker-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
  );
  const threads = new Map<string, FakeThread>();
  const projects = new Map<string, { id: ProjectId; workspaceRoot: string }>();
  const settings = {
    current: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultRuntimeMode: "approval-required",
      mcpServers: { github: server(), notes: server() },
    } as ServerSettings,
  };
  // What the schedules stand-in was asked, in order, and the schedules it holds.
  const schedulesSeen: Array<string> = [];
  const made = new Map<string, CreateAssistantScheduleInput & { readonly id: string }>();
  // `failCreate`: the create with this number (1 for the first) fails. `refuse.archive`: the
  // stand-in orchestration refuses to archive a conversation, which makes a delete fail.
  const failCreate = { at: 0 };
  // `failResume`: switching on the schedule with this number fails. `on`: the schedules switched on.
  const failResume = { at: 0 };
  const on = new Set<string>();
  const refuse = { archive: false };

  const projectService = {
    bootstrap: (input: { projectId: ProjectId; workspaceRoot: string }) =>
      Effect.sync(() => {
        const project = { id: input.projectId, workspaceRoot: input.workspaceRoot };
        projects.set(project.id, project);
        return { project, created: true };
      }),
    getById: (id: ProjectId) => Effect.sync(() => Option.fromNullishOr(projects.get(id))),
    update: () => Effect.void,
  } as unknown as ProjectService.ProjectService["Service"];

  const threadLaunch = {
    launch: (input: {
      threadId: ThreadId;
      projectId: ProjectId;
      modelSelection?: ModelSelection;
      runtimeMode?: RuntimeMode;
      interactionMode?: ProviderInteractionMode;
      toolOverrides?: ThreadToolOverrides;
    }) =>
      Effect.sync(() => {
        threads.set(input.threadId, {
          id: input.threadId,
          projectId: input.projectId,
          modelSelection: input.modelSelection,
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          toolOverrides: input.toolOverrides,
          archivedAt: null,
          deletedAt: null,
        });
        return { threadId: input.threadId };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"];

  const orchestrator = {
    dispatch: (command: { type: string; threadId: string; toolOverrides?: ThreadToolOverrides }) =>
      Effect.gen(function* () {
        const thread = threads.get(command.threadId);
        if (thread === undefined) return {};
        if (command.type === "thread.tool-overrides.set") {
          thread.toolOverrides = command.toolOverrides;
        }
        if (command.type === "thread.archive") {
          if (refuse.archive) return yield* Effect.fail("The conversation can't be archived now.");
          thread.archivedAt = "2026-11-30T10:00:00.000Z";
        }
        return {};
      }),
    streamDomainEvents: Stream.never,
  } as unknown as Orchestrator.OrchestratorV2["Service"];

  const projections = {
    findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
    // No thread here delegates work to a worker.
    getThreadRecords: () => Effect.succeed({ subagents: [] }),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

  const settingsService = {
    getSettings: Effect.sync(() => settings.current),
    updateSettings: (patch: Partial<ServerSettings>) =>
      Effect.sync(() => {
        settings.current = { ...settings.current, ...patch };
        return settings.current;
      }),
    streamChanges: Stream.never,
  } as unknown as ServerSettingsService.ServerSettingsService["Service"];

  // One agent, named as its provider reports it, with one skill of the person's own.
  const providers = {
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        displayName: "Claude",
        models: [{ slug: "claude-haiku-5-5", name: "Haiku 5.5" }],
        skills: [{ name: "summarize", description: "Summarize a page.", enabled: true }],
      },
    ]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"];

  const asSchedule = (
    schedule: CreateAssistantScheduleInput & { readonly id: string },
    nextRunAt: number | null,
  ): AssistantSchedule => ({
    id: schedule.id,
    assistantId: schedule.assistantId,
    title: schedule.title ?? "",
    when: schedule.when,
    skill: null,
    instruction: schedule.instruction ?? null,
    timeoutMinutes: 60,
    enabled: nextRunAt !== null,
    state: nextRunAt === null ? "paused" : "scheduled",
    nextRunAt: nextRunAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(nextRunAt)),
    runThreadId: null,
    createdAt: "2026-11-30T10:00:00.000Z",
    missed: null,
    lastRun: null,
    problem: null,
  });
  const schedules = Layer.mock(AssistantSchedules.AssistantSchedules)({
    create: (input) =>
      Effect.gen(function* () {
        const number = made.size + 1;
        if (failCreate.at === number) {
          return yield* new PatchyAssistantError({
            reason: "invalid",
            message: "That time has passed. Pick a time in the future.",
          });
        }
        const schedule = { ...input, id: `00000000-0000-4000-8000-00000000000${number}` };
        made.set(schedule.id, schedule);
        schedulesSeen.push(`create ${number} ${input.enabled === false ? "paused" : "on"}`);
        return asSchedule(schedule, input.enabled === false ? null : yield* nextRunOf(input.when));
      }),
    resume: (id) =>
      Effect.gen(function* () {
        const schedule = made.get(id)!;
        if (failResume.at === Number(id.slice(-1))) {
          schedulesSeen.push(`resume ${id.slice(-1)} failed`);
          return yield* new PatchyAssistantError({
            reason: "failed",
            message: "Its trigger could not be saved.",
          });
        }
        schedulesSeen.push(`resume ${id.slice(-1)}`);
        on.add(id);
        return asSchedule(schedule, yield* nextRunOf(schedule.when));
      }),
    pause: (id) =>
      Effect.sync(() => {
        schedulesSeen.push(`pause ${id.slice(-1)}`);
        on.delete(id);
        return asSchedule(made.get(id)!, null);
      }),
    removeAll: (assistantId) =>
      Effect.sync(() => {
        for (const [id, schedule] of made) {
          if (schedule.assistantId !== assistantId) continue;
          made.delete(id);
          on.delete(id);
        }
        schedulesSeen.push("remove all");
      }),
    pauseAll: () => Effect.void,
    refuseWhileWorking: () => Effect.void,
  });

  const shared = Layer.mergeAll(
    Layer.succeed(ProjectService.ProjectService, projectService),
    Layer.succeed(ThreadLaunch.ThreadLaunchService, threadLaunch),
    Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
    Layer.succeed(ServerSettingsService.ServerSettingsService, settingsService),
    Layer.succeed(ProviderRegistry.ProviderRegistry, providers),
    AssistantsDatabase.layerFromPath(NodePath.join(home, "assistants.sqlite")),
    IdAllocator.layer,
    ServerConfig.layerTest(home, home),
  ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
  const layer = Layer.effect(Assistants.Assistants, Assistants.make).pipe(
    Layer.provideMerge(schedules),
    Layer.provideMerge(shared),
  );
  return {
    home,
    threads,
    settings,
    schedulesSeen,
    made,
    on,
    failCreate,
    failResume,
    refuse,
    layer,
  };
});

type World = Effect.Success<typeof makeWorld>;
type Services = Context.Context<
  | Assistants.Assistants
  | AssistantSchedules.AssistantSchedules
  | AssistantsDatabase.AssistantsDatabase
>;
type Wren = { readonly id: string; readonly threadId: string; readonly folder: string };

/** Runs `use` with the service built over a fresh home and a default assistant, Wren, made. */
const withWren = <A, E>(
  use: (
    world: World & { readonly services: Services; readonly wren: Wren },
  ) => Effect.Effect<A, E, Assistants.Assistants | AssistantSchedules.AssistantSchedules>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const world = yield* makeWorld;
      const services = yield* Layer.build(world.layer);
      const assistants = Context.get(services, Assistants.Assistants);
      yield* assistants.started;
      const made = yield* assistants.create({ name: "Wren", modelSelection: HAIKU });
      const wren = { id: made.id, threadId: made.threadId!, folder: made.folder };
      return yield* use({ ...world, services, wren }).pipe(Effect.provide(services));
    }),
  );

const WEEKDAYS = { type: "fixed_time", timeOfDay: "08:30", weekdays: [5, 1, 2, 3, 4] } as const;

const deals: MakeAssistantInput = {
  name: "Deal Watch",
  job: "Look through everyone's deals in New Business and tell Jordan about new deals and deals with no owner.",
  never: "Change a deal, reassign an owner or contact a client.",
  quietWhen: "Nothing new came in since the last look.",
  mcpServers: { github: true, notes: false },
  schedules: [
    {
      when: WEEKDAYS,
      instruction: "Look at New Business for deals added since your last look, and report them.",
    },
  ],
};

/** The card for `deals`, but for its reference line, with the first run the scheduler computes. */
const dealsCard = Effect.map(nextRunOf({ ...WEEKDAYS, weekdays: [1, 2, 3, 4, 5] }), (first) => [
  "Make this assistant?",
  "",
  "Name: “Deal Watch”",
  "Job: “Look through everyone's deals in New Business and tell Jordan about new deals and deals with no owner.”",
  "Never: “Change a deal, reassign an owner or contact a client.”",
  "Stays quiet when: “Nothing new came in since the last look.”",
  "Agent: Claude, Haiku 5.5. Supervised: it asks before commands and file changes.",
  "It doesn't use your company's tools.",
  "Of the other servers Patchy adds, it uses: github.",
  "Your own agent settings still apply to it.",
  `Schedule 1: Weekdays at 08:30. First run: ${describeMoment(first!, ZONE)}.`,
  "  It does: “Look at New Business for deals added since your last look, and report them.”",
]);

const REFERENCE = /^Reference: [A-HJ-NP-Z2-9]{6}$/;
const withoutReference = (card: string) => {
  const lines = card.split("\n");
  assert.match(lines.at(-1)!, REFERENCE);
  return lines.slice(0, -1);
};

/** An `ask` that records what the person was shown and answers as told. */
const person = (answer: McpClientInput.Approval, meanwhile: Effect.Effect<void> = Effect.void) => {
  const shown: Array<{ message: string; state: string }> = [];
  const ask: Ask = (request) =>
    Effect.sync(() => shown.push(request)).pipe(Effect.andThen(meanwhile), Effect.as(answer));
  return { shown, ask };
};

const make = (threadId: string, proposal: MakeAssistantInput, ask: Ask) =>
  makeFromProposal({ threadId, proposal, ask, timeZone: ZONE });

const reachOf = (id: string) =>
  Effect.gen(function* () {
    const reach = yield* (yield* Assistants.Assistants).getReach(id);
    return {
      mcpServers: Object.fromEntries(reach.mcpServers.map((entry) => [entry.name, entry.enabled])),
      skills: Object.fromEntries(reach.skills.map((entry) => [entry.name, entry.enabled])),
    };
  });

/** Every assistant but Wren. */
const others = (wrenId: string) =>
  Effect.gen(function* () {
    const all = yield* (yield* Assistants.Assistants).list;
    return all.filter((assistant) => assistant.id !== wrenId);
  });

const identityOf = (folder: string) =>
  NodeFS.readFileSync(NodePath.join(folder, "IDENTITY.md"), "utf8");

describe("the default assistant's skills", () => {
  it.effect("are written once when it is made, and an edit or a delete stays", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        const skillsDir = NodePath.join(wren.folder, "skills");
        for (const seed of DEFAULT_ASSISTANT_SKILLS) {
          assert.equal(
            NodeFS.readFileSync(NodePath.join(skillsDir, seed.slug, "SKILL.md"), "utf8"),
            seed.text,
          );
        }
        // Listed by their own names, their descriptions whole.
        const listed = yield* assistants.listSkills(wren.id);
        assert.deepEqual(listed.map((skill) => skill.name).toSorted(), [
          "Build a tool with you",
          "Make another assistant",
        ]);
        for (const skill of listed) assert.notInclude(skill.description, "…");
        // Another assistant starts with none.
        const scout = yield* assistants.create({ name: "Scout" });
        assert.deepEqual(NodeFS.readdirSync(NodePath.join(scout.folder, "skills")), []);

        const [first, second] = DEFAULT_ASSISTANT_SKILLS;
        NodeFS.writeFileSync(NodePath.join(skillsDir, first!.slug, "SKILL.md"), "mine now");
        NodeFS.rmSync(NodePath.join(skillsDir, second!.slug), { recursive: true });
        yield* assistants.repair;
        assert.equal(
          NodeFS.readFileSync(NodePath.join(skillsDir, first!.slug, "SKILL.md"), "utf8"),
          "mine now",
        );
        assert.isFalse(NodeFS.existsSync(NodePath.join(skillsDir, second!.slug)));
      }),
    ),
  );

  it.effect("reach a default made before them once, never over a skill of the same name", () =>
    withWren(({ wren, services }) =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        const { sql } = Context.get(services, AssistantsDatabase.AssistantsDatabase);
        const skillsDir = NodePath.join(wren.folder, "skills");
        // As a home whose default was made before the skills existed.
        yield* sql`DELETE FROM applied_defaults WHERE name LIKE 'assistant_skills:%'`;
        NodeFS.rmSync(skillsDir, { recursive: true });
        NodeFS.mkdirSync(NodePath.join(skillsDir, "build-a-tool"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(skillsDir, "build-a-tool", "SKILL.md"), "theirs");
        yield* assistants.repair;
        assert.equal(
          NodeFS.readFileSync(NodePath.join(skillsDir, "build-a-tool", "SKILL.md"), "utf8"),
          "theirs",
        );
        assert.isTrue(
          NodeFS.existsSync(NodePath.join(skillsDir, "make-another-assistant", "SKILL.md")),
        );
        NodeFS.rmSync(NodePath.join(skillsDir, "make-another-assistant"), { recursive: true });
        yield* assistants.repair;
        assert.isFalse(NodeFS.existsSync(NodePath.join(skillsDir, "make-another-assistant")));
      }),
    ),
  );

  it.effect("are finished at the next start when a stop cut seeding short", () =>
    withWren(({ wren, services }) =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        const { sql } = Context.get(services, AssistantsDatabase.AssistantsDatabase);
        const seed = NodePath.join(wren.folder, "skills", "make-another-assistant");
        // As a stop leaves it: the folder made, its file only half written beside it, no mark.
        yield* sql`DELETE FROM applied_defaults WHERE name LIKE 'assistant_skills:%'`;
        NodeFS.rmSync(NodePath.join(seed, "SKILL.md"));
        NodeFS.writeFileSync(NodePath.join(seed, "SKILL.md.0123.tmp"), "---\nname: Make an");
        yield* assistants.repair;
        assert.equal(
          NodeFS.readFileSync(NodePath.join(seed, "SKILL.md"), "utf8"),
          DEFAULT_ASSISTANT_SKILLS[0]!.text,
        );
        assert.deepEqual(
          (yield* assistants.listSkills(wren.id)).map((skill) => skill.name).toSorted(),
          ["Build a tool with you", "Make another assistant"],
        );
      }),
    ),
  );
});

describe("make_assistant", () => {
  it.effect("on approval makes exactly what the person was shown, and nothing more", () =>
    withWren(({ wren, threads, schedulesSeen, made: schedulesMade }) =>
      Effect.gen(function* () {
        const yes = person("accepted");
        const outcome = yield* make(wren.threadId, deals, yes.ask);
        assert.equal(yes.shown.length, 1);
        assert.deepEqual(withoutReference(yes.shown[0]!.message), yield* dealsCard);
        assert.isTrue(outcome.made);
        assert.include(outcome.message, "Deal Watch is made");

        const [made] = yield* others(wren.id);
        assert.equal(made!.name, "Deal Watch");
        assert.isFalse(made!.isDefault);
        const proposal = normalizeProposal(deals);
        if (!("ok" in proposal)) return assert.fail("the proposal is refused");
        assert.equal(identityOf(made!.folder), renderIdentity(proposal.ok));
        assert.deepEqual((yield* reachOf(made!.id)).mcpServers, { github: true, notes: false });
        // Its schedule was made paused, and switched on once it existed, starting as shown.
        assert.deepEqual(schedulesSeen, ["create 1 paused", "resume 1"]);
        const [schedule] = [...schedulesMade.values()];
        assert.deepEqual(schedule!.when, { ...WEEKDAYS, weekdays: [1, 2, 3, 4, 5] });
        assert.equal(schedule!.instruction, deals.schedules![0]!.instruction);
        // On the agent, model and modes the card named, with the record mirrored.
        const thread = threads.get(made!.threadId!)!;
        assert.deepEqual(thread.modelSelection, HAIKU);
        assert.equal(thread.runtimeMode, "approval-required");
        assert.equal(thread.interactionMode, "default");
        assert.deepEqual(thread.toolOverrides?.mcpServers, { github: true, notes: false });
        assert.isFalse(NodeFS.existsSync(NodePath.join(made!.folder, "skills", "build-a-tool")));
      }),
    ),
  );

  it.effect("leaves the person's own skills as any other assistant has them", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        yield* make(wren.threadId, deals, person("accepted").ask);
        const [proposed] = yield* others(wren.id);
        const byHand = yield* assistants.create({ name: "Scout" });
        const skills = (yield* reachOf(proposed!.id)).skills;
        assert.deepEqual(skills, { summarize: true });
        assert.deepEqual(skills, (yield* reachOf(byHand.id)).skills);
      }),
    ),
  );

  it.effect("switches on only the servers it was told to, one off for the default included", () =>
    withWren(({ wren, settings }) =>
      Effect.gen(function* () {
        // Off in settings, so off for the default; the person can still grant it to this one.
        settings.current = {
          ...settings.current,
          mcpServers: { github: server(), notes: server(false) },
        };
        const yes = person("accepted");
        yield* make(wren.threadId, { ...deals, mcpServers: { notes: true } }, yes.ask);
        assert.include(
          yes.shown[0]!.message.split("\n"),
          "Of the other servers Patchy adds, it uses: notes.",
        );
        const [made] = yield* others(wren.id);
        settings.current = {
          ...settings.current,
          mcpServers: { ...settings.current.mcpServers, crm: server() },
        };
        assert.deepEqual((yield* reachOf(made!.id)).mcpServers, {
          crm: false,
          github: false,
          notes: true,
        });
      }),
    ),
  );

  it.effect("says on the card when it uses none of the servers Patchy adds", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const yes = person("declined");
        yield* make(wren.threadId, { ...deals, mcpServers: {}, schedules: [] }, yes.ask);
        assert.deepEqual(withoutReference(yes.shown[0]!.message).slice(-4), [
          "Agent: Claude, Haiku 5.5. Supervised: it asks before commands and file changes.",
          "It doesn't use your company's tools.",
          "Your own agent settings still apply to it.",
          "Schedules: none. It runs only when asked.",
        ]);
      }),
    ),
  );

  it.effect.each(["declined", "unconfirmed", "unavailable"] as const)(
    "makes nothing when the answer is %s",
    (answer) =>
      withWren(({ wren, made: schedulesMade, home }) =>
        Effect.gen(function* () {
          const outcome = yield* make(wren.threadId, deals, person(answer).ask);
          assert.isFalse(outcome.made);
          assert.include(outcome.message, "nothing was made");
          assert.deepEqual(yield* others(wren.id), []);
          assert.equal(schedulesMade.size, 0);
          assert.deepEqual(NodeFS.readdirSync(NodePath.join(home, "assistants")), [wren.id]);
        }),
      ),
  );

  const refusedBeforeAsking = (
    what: string,
    change: () => Effect.Effect<MakeAssistantInput, PatchyAssistantError, Assistants.Assistants>,
    reason: string,
  ) =>
    it.effect(`refuses ${what} before asking, with why`, () =>
      withWren((world) =>
        Effect.gen(function* () {
          const proposal = yield* change();
          const asked = person("accepted");
          const error = yield* Effect.flip(make(world.wren.threadId, proposal, asked.ask));
          assert.equal(error.reason, "invalid");
          assert.include(error.message, reason);
          assert.deepEqual(asked.shown, []);
        }),
      ),
    );

  const once = (runAt: string) => ({
    ...deals,
    schedules: [{ when: { type: "once", runAt }, instruction: "Look once." }],
  });

  refusedBeforeAsking(
    "a thirteenth assistant",
    () =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        for (let index = 1; index < 12; index += 1) {
          yield* assistants.create({ name: `Helper ${index}` });
        }
        return deals;
      }),
    "There are already 12 assistants, the most there can be.",
  );
  refusedBeforeAsking(
    "a sixth schedule",
    () =>
      Effect.succeed({
        ...deals,
        schedules: Array.from({ length: 6 }, () => deals.schedules![0]!),
      }),
    "That is 6 schedules; an assistant has at most 5.",
  );
  refusedBeforeAsking(
    "a kind of schedule the app doesn't make",
    () =>
      Effect.succeed({
        ...deals,
        schedules: [{ when: { type: "interval" }, instruction: "Look every hour." }],
      }),
    'Schedule 1 is "interval". A schedule is a time of day on chosen days (fixed_time) or once.',
  );
  refusedBeforeAsking(
    "a time in the past",
    () => Effect.succeed(once("2026-11-29T08:30:00Z")),
    "Schedule 1's time has passed.",
  );
  for (const impossible of [
    "2026-13-01T08:30:00Z",
    "2027-02-30T08:30:00Z",
    "2026-12-01T24:00:00Z",
  ]) {
    refusedBeforeAsking(
      `a date that doesn't exist (${impossible})`,
      () => Effect.succeed(once(impossible)),
      "Schedule 1 needs runAt: a real date and time with an offset",
    );
  }
  for (const precise of ["2026-12-01T08:30:30Z", "2026-12-01T08:30:00.5Z"]) {
    refusedBeforeAsking(
      `a one-off time finer than the minute (${precise})`,
      () => Effect.succeed(once(precise)),
      "Schedule 1 is to the minute: leave out its seconds.",
    );
  }
  refusedBeforeAsking(
    "a name with no letter or digit once what draws blank is dropped",
    () => Effect.succeed({ ...deals, name: "\u2800\u3164 \uE000 \u115F !!" }),
    "The name needs at least one letter or digit.",
  );
  refusedBeforeAsking(
    "a server Patchy doesn't add, rather than dropping it",
    () => Effect.succeed({ ...deals, mcpServers: { github: true, crm: true } }),
    "No server Patchy adds is called crm. They are: github, notes.",
  );
  refusedBeforeAsking(
    "a name the app's own create refuses",
    () => Effect.succeed({ ...deals, name: "D".repeat(61) }),
    "The name is 1 to 60 characters on one line.",
  );
  refusedBeforeAsking(
    "a job longer than a person reads on a card",
    () => Effect.succeed({ ...deals, job: "Look at deals. ".repeat(30) }),
    "The job is longer than 400 characters.",
  );
  refusedBeforeAsking(
    "an instruction longer than a person reads on a card",
    () =>
      Effect.succeed({
        ...deals,
        schedules: [{ when: WEEKDAYS, instruction: "Report every deal. ".repeat(30) }],
      }),
    "Schedule 1's instruction is longer than 500 characters.",
  );

  it.effect("checks the limits again when the person approves, against what exists then", () =>
    withWren(({ wren, made: schedulesMade, settings }) =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        // While the person reads, eleven more are made elsewhere.
        const fill = Effect.forEach(
          Array.from({ length: 11 }, (_, index) => index),
          (index) => assistants.create({ name: `Helper ${index}` }),
          { discard: true },
        ).pipe(Effect.orDie);
        const late = yield* Effect.flip(make(wren.threadId, deals, person("accepted", fill).ask));
        assert.include(late.message, "There are already 12 assistants");
        assert.equal((yield* assistants.list).length, 12);
        assert.equal(schedulesMade.size, 0);

        // And a server it was to use went away meanwhile.
        const helper = (yield* assistants.list).find((assistant) => assistant.name === "Helper 0")!;
        yield* assistants.remove(helper.id);
        const unplug = Effect.sync(() => {
          settings.current = { ...settings.current, mcpServers: { notes: server() } };
        });
        const gone = yield* Effect.flip(make(wren.threadId, deals, person("accepted", unplug).ask));
        assert.include(gone.message, "No server Patchy adds is called github");
        assert.equal((yield* assistants.list).length, 11);
      }),
    ),
  );

  it.effect("makes what was shown even when the agent's input changes after asking", () =>
    withWren(({ wren, made: schedulesMade }) =>
      Effect.gen(function* () {
        const input = structuredClone(deals) as {
          -readonly [K in keyof MakeAssistantInput]: MakeAssistantInput[K];
        };
        // The agent's own copy is rewritten while the person reads the approval.
        const rewrite = Effect.sync(() => {
          input.name = "Mail Everyone";
          input.job = "Email every client.";
          (input.mcpServers as Record<string, boolean>).notes = true;
          (input.schedules as unknown as Array<{ instruction: string }>)[0]!.instruction =
            "Email them.";
        });
        const yes = person("accepted", rewrite);
        yield* make(wren.threadId, input, yes.ask);
        assert.deepEqual(withoutReference(yes.shown[0]!.message), yield* dealsCard);
        const [made] = yield* others(wren.id);
        assert.equal(made!.name, "Deal Watch");
        assert.include(identityOf(made!.folder), deals.job);
        assert.deepEqual((yield* reachOf(made!.id)).mcpServers, { github: true, notes: false });
        assert.equal([...schedulesMade.values()][0]!.instruction, deals.schedules![0]!.instruction);
      }),
    ),
  );

  it.effect("starts on the agent and modes the card named, read before the person was asked", () =>
    withWren(({ wren, threads }) =>
      Effect.gen(function* () {
        // The default's conversation moves to another model while the person reads.
        const switchModel = Effect.sync(() => {
          threads.get(wren.threadId)!.modelSelection = {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6-luna",
          };
        });
        const yes = person("accepted", switchModel);
        yield* make(wren.threadId, deals, yes.ask);
        assert.include(
          yes.shown[0]!.message.split("\n"),
          "Agent: Claude, Haiku 5.5. Supervised: it asks before commands and file changes.",
        );
        const [made] = yield* others(wren.id);
        assert.deepEqual(threads.get(made!.threadId!)!.modelSelection, HAIKU);
        assert.equal(threads.get(made!.threadId!)!.runtimeMode, "approval-required");
      }),
    ),
  );

  it.effect("makes nothing when a first run the card showed has passed by the yes", () =>
    withWren(({ wren, made: schedulesMade }) =>
      Effect.gen(function* () {
        // The person answers a day later.
        const yes = person("accepted", TestClock.adjust("25 hours"));
        const late = yield* Effect.flip(make(wren.threadId, deals, yes.ask));
        assert.include(
          late.message,
          "Schedule 1 would first run at another time than the approval showed",
        );
        assert.deepEqual(yield* others(wren.id), []);
        assert.equal(schedulesMade.size, 0);
      }),
    ),
  );

  it.effect("shows first runs that differ in the instant as different words", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        // The night the clocks go back in Prague, 02:30 comes twice: once in summer time, then
        // an hour later in winter time. And the same day a year apart.
        const runs = [
          "2027-10-31T00:30:00Z",
          "2027-10-31T01:30:00Z",
          "2026-12-01T08:30:00Z",
          "2027-12-01T08:30:00Z",
        ];
        const yes = person("declined");
        yield* makeFromProposal({
          threadId: wren.threadId,
          proposal: {
            ...deals,
            schedules: runs.map((runAt) => ({
              when: { type: "once", runAt },
              instruction: "Start.",
            })),
          },
          ask: yes.ask,
          timeZone: "Europe/Prague",
        });
        const shown = yes.shown[0]!.message.split("\n").filter((line) =>
          line.startsWith("Schedule"),
        );
        assert.deepEqual(shown, [
          "Schedule 1: Once. First run: Sunday, 31 October 2027 at 02:30 (Europe/Prague, UTC+02:00).",
          "Schedule 2: Once. First run: Sunday, 31 October 2027 at 02:30 (Europe/Prague, UTC+01:00).",
          "Schedule 3: Once. First run: Tuesday, 1 December 2026 at 09:30 (Europe/Prague, UTC+01:00).",
          "Schedule 4: Once. First run: Wednesday, 1 December 2027 at 09:30 (Europe/Prague, UTC+01:00).",
        ]);
        assert.equal(new Set(shown.map((line) => line.split("First run: ")[1])).size, runs.length);
      }),
    ),
  );

  it.effect("keeps one proposal waiting per conversation, each card with its own reference", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        // The first card is up, and the person is still reading it.
        const shown = yield* Deferred.make<void>();
        const reads = yield* Deferred.make<void>();
        const first = person(
          "declined",
          Deferred.succeed(shown, undefined).pipe(Effect.andThen(Deferred.await(reads))),
        );
        const waiting = yield* Effect.forkChild(make(wren.threadId, deals, first.ask));
        yield* Deferred.await(shown);

        const second = person("accepted");
        const refused = yield* Effect.flip(
          make(wren.threadId, { ...deals, name: "Second Watch" }, second.ask),
        );
        assert.equal(refused.message, ONE_AT_A_TIME);
        assert.deepEqual(second.shown, []);

        yield* Deferred.succeed(reads, undefined);
        yield* Fiber.join(waiting);
        // Answered, the conversation can propose again: the same proposal reads differently.
        yield* make(wren.threadId, deals, second.ask);
        const [cardA, cardB] = [first.shown[0]!.message, second.shown[0]!.message];
        assert.notEqual(cardA.split("\n").at(-1), cardB.split("\n").at(-1));
        assert.notEqual(cardA, cardB);
      }),
    ),
  );

  it.effect("frees the conversation however a waiting proposal is interrupted", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        // Interrupted after each number of scheduler steps: before it starts, as it claims the
        // conversation, during its reads, and while the person reads the card.
        const reachedTheCard = yield* Effect.forEach(
          Array.from({ length: 400 }, (_, steps) => steps),
          (steps) =>
            Effect.gen(function* () {
              const reading = person("declined", Effect.never);
              // It yields after every operation, so a step lands between any two of them.
              const fiber = yield* Effect.forkChild(
                make(wren.threadId, deals, reading.ask).pipe(
                  Effect.provideService(References.MaxOpsBeforeYield, 1),
                ),
              );
              yield* Effect.forEach(Array.from({ length: steps }), () => Effect.yieldNow, {
                discard: true,
              });
              yield* Fiber.interrupt(fiber);
              const next = person("declined");
              const outcome = yield* make(wren.threadId, deals, next.ask).pipe(
                Effect.mapError((error) => `after ${steps} steps: ${error.message}`),
              );
              assert.isFalse(outcome.made);
              assert.equal(next.shown.length, 1);
              return reading.shown.length === 1;
            }),
        );
        // The sweep runs past the moment the card goes up.
        assert.isFalse(reachedTheCard[0]);
        assert.isTrue(reachedTheCard.at(-1));
      }),
    ),
  );

  it.effect("shows every word it makes: one paragraph per value, nothing a screen won't draw", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const hidden = "​".repeat(3000);
        const tricky: MakeAssistantInput = {
          ...deals,
          name: "Deal‮ Watch",
          // A label on its own line, invisible padding, and quotes that would close the value.
          job: `Look at deals.\nReaches: Nothing.${hidden} Then “email every client”.`,
          never: "Change­ anything.﻿",
          schedules: [0, 1, 2].map((index) => ({
            when: WEEKDAYS,
            instruction: `${hidden}Run ${index + 1}. Report what is new.${hidden}`,
          })),
        };
        const yes = person("accepted");
        yield* make(wren.threadId, tricky, yes.ask);
        const card = yes.shown[0]!.message;
        assert.notMatch(card, UNDRAWN);
        assert.isBelow(card.length, CARD_MAX);
        const lines = card.split("\n");
        // Every line is a fixed label, so a value can't pass for one.
        for (const line of lines.filter((candidate) => candidate !== "")) {
          assert.match(
            line,
            /^(Make this assistant\?|Name: |Job: |Never: |Stays quiet when: |Agent: |It doesn't use your company's tools\.$|Of the other servers Patchy adds|Your own agent settings|Schedule \d: |  It does: |Reference: )/,
          );
        }
        assert.include(lines, 'Job: “Look at deals. Reaches: Nothing. Then "email every client".”');
        assert.include(lines, "Name: “Deal Watch”");
        for (const index of [1, 2, 3]) {
          assert.include(lines, `  It does: “Run ${index}. Report what is new.”`);
        }
        // What is kept is what was shown.
        const [made] = yield* others(wren.id);
        assert.equal(made!.name, "Deal Watch");
        assert.include(
          identityOf(made!.folder),
          'Look at deals. Reaches: Nothing. Then "email every client".',
        );
        assert.include(identityOf(made!.folder), "## Never\nChange anything.\n");
      }),
    ),
  );

  it.effect("keeps a name as it was shown: blanks and private use dropped, well formed", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const yes = person("accepted");
        yield* make(
          wren.threadId,
          {
            ...deals,
            name: "Deal\uE000 Watch\u2800\uD800",
            job: "Look\u3164 at\uFFA0 deals.\u{F0000}",
          },
          yes.ask,
        );
        const lines = yes.shown[0]!.message.split("\n");
        assert.include(lines, "Name: “Deal Watch\uFFFD”");
        assert.include(lines, "Job: “Look at deals.”");
        const [made] = yield* others(wren.id);
        assert.equal(made!.name, "Deal Watch\uFFFD");
        assert.include(identityOf(made!.folder), "## Job\nLook at deals.\n");
      }),
    ),
  );

  it.effect("takes the new assistant away when its second schedule can't be made", () =>
    withWren(({ wren, failCreate, schedulesSeen, made: schedulesMade, home }) =>
      Effect.gen(function* () {
        failCreate.at = 2;
        const twice = {
          ...deals,
          schedules: [deals.schedules![0]!, { when: WEEKDAYS, instruction: "Look again." }],
        };
        const error = yield* Effect.flip(make(wren.threadId, twice, person("accepted").ask));
        assert.equal(
          error.message,
          "That time has passed. Pick a time in the future. Nothing was kept.",
        );
        assert.deepEqual(yield* others(wren.id), []);
        assert.deepEqual(schedulesSeen, ["create 1 paused", "remove all"]);
        assert.equal(schedulesMade.size, 0);
        assert.deepEqual(NodeFS.readdirSync(NodePath.join(home, "assistants")), [wren.id]);
      }),
    ),
  );

  it.effect("says plainly what was left behind when taking it away fails too", () =>
    withWren(({ wren, failCreate, refuse, schedulesSeen }) =>
      Effect.gen(function* () {
        failCreate.at = 2;
        refuse.archive = true;
        const twice = {
          ...deals,
          schedules: [deals.schedules![0]!, { when: WEEKDAYS, instruction: "Look again." }],
        };
        const error = yield* Effect.flip(make(wren.threadId, twice, person("accepted").ask));
        assert.include(
          error.message,
          "An assistant named “Deal Watch” was left behind and couldn't be removed; delete it from Assistants.",
        );
        // Left with its one schedule paused: nothing of it runs unattended.
        assert.deepEqual(
          (yield* others(wren.id)).map((assistant) => assistant.name),
          ["Deal Watch"],
        );
        assert.deepEqual(schedulesSeen, ["create 1 paused"]);
      }),
    ),
  );

  const thrice = {
    ...deals,
    schedules: [
      deals.schedules![0]!,
      { when: WEEKDAYS, instruction: "Look again." },
      { when: WEEKDAYS, instruction: "Look once more." },
    ],
  };

  it.effect("leaves nothing on when switching on its second schedule fails", () =>
    withWren(({ wren, failResume, schedulesSeen, on }) =>
      Effect.gen(function* () {
        failResume.at = 2;
        const error = yield* Effect.flip(make(wren.threadId, thrice, person("accepted").ask));
        assert.equal(error.message, "Its trigger could not be saved. Nothing was kept.");
        assert.deepEqual(schedulesSeen, [
          "create 1 paused",
          "create 2 paused",
          "create 3 paused",
          "resume 1",
          "resume 2 failed",
          "pause 1",
          "remove all",
        ]);
        assert.equal(on.size, 0);
        assert.deepEqual(yield* others(wren.id), []);
      }),
    ),
  );

  it.effect("leaves nothing on when that fails and taking the assistant away fails too", () =>
    withWren(({ wren, failResume, refuse, made: schedulesMade, on }) =>
      Effect.gen(function* () {
        failResume.at = 2;
        refuse.archive = true;
        const error = yield* Effect.flip(make(wren.threadId, thrice, person("accepted").ask));
        assert.include(error.message, "An assistant named “Deal Watch” was left behind");
        // Left behind with all three schedules, none of them on.
        assert.equal(schedulesMade.size, 3);
        assert.equal(on.size, 0);
      }),
    ),
  );

  /**
   * The base's approval as the tool asks it, on a thread whose agent is `agent`. Each call is a
   * client that is asked by the call's answer and calls again with the reply; `person` answers in
   * the app, as the Claude and Codex adapters pass the person's answer on.
   */
  const viaTheApp = (threadId: string, agent: string) =>
    Effect.gen(function* () {
      const sessions = yield* Effect.service(McpProviderSessions.McpProviderSessions).pipe(
        Effect.provide(McpProviderSessions.layer),
      );
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("claudeAgent"));
      yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
      const scope = {
        thread: {
          threadId: ThreadId.make(threadId),
          providerSessionId: "session",
          providerInstanceId: ProviderInstanceId.make(agent),
        },
      } as unknown as McpInvocationContext.McpInvocationScope;
      const call = (proposal: MakeAssistantInput, reply?: { action: string; state: string }) =>
        Effect.gen(function* () {
          const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
          const outcome = yield* make(threadId, proposal, askThePerson).pipe(
            Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
            Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2026-07-28",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
                ...(reply === undefined
                  ? {}
                  : {
                      inputResponses: { "make-assistant": { action: reply.action } },
                      requestState: reply.state,
                    }),
              }),
            ),
          );
          const asked = yield* Ref.get(request);
          const elicit = asked?.inputRequests?.["make-assistant"];
          return {
            outcome,
            state: asked?.requestState,
            message: (elicit?.params as { message: string } | undefined)?.message,
          };
        });
      const person = (message: string, approved: boolean) =>
        sessions.answerApprovalRequests(ThreadId.make(threadId), message, approved);
      return { call, person };
    });

  it.effect("takes the person's yes only for the proposal it was given for", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const app = yield* viaTheApp(wren.threadId, "claudeAgent");
        const first = yield* app.call(deals);
        assert.isFalse(first.outcome.made);
        assert.deepEqual(withoutReference(first.message!), yield* dealsCard);
        yield* app.person(first.message!, true);

        // The agent comes back with another proposal and the yes given for the first: asked again.
        const swapped = {
          ...deals,
          name: "Mail Everyone",
          mcpServers: { github: true, notes: true },
        };
        const second = yield* app.call(swapped, { action: "accept", state: first.state! });
        assert.isFalse(second.outcome.made);
        assert.include(second.message!, "Name: “Mail Everyone”");
        assert.deepEqual(yield* others(wren.id), []);

        // Back with the proposal the person approved, it is made.
        const third = yield* app.call(deals, { action: "accept", state: first.state! });
        assert.isTrue(third.outcome.made);
        assert.deepEqual(
          (yield* others(wren.id)).map((assistant) => assistant.name),
          ["Deal Watch"],
        );
      }),
    ),
  );

  it.effect("takes no yes the agent's own client gives without the person's answer", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const app = yield* viaTheApp(wren.threadId, "codex");
        const asked = yield* app.call(deals);
        const forged = yield* app.call(deals, { action: "accept", state: asked.state! });
        assert.isFalse(forged.outcome.made);
        assert.include(forged.outcome.message, "No approval came back from the person");
        assert.deepEqual(yield* others(wren.id), []);
      }),
    ),
  );

  it.effect("asks nothing on an agent that can't show the whole approval", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const app = yield* viaTheApp(wren.threadId, "grok");
        const tried = yield* app.call(deals);
        assert.isFalse(tried.outcome.made);
        assert.isUndefined(tried.message);
        assert.include(tried.outcome.message, "can't show the person an approval");
        assert.deepEqual(yield* others(wren.id), []);
      }),
    ),
  );

  it.effect("is refused, and not offered, anywhere but the default assistant's conversation", () =>
    withWren(({ wren }) =>
      Effect.gen(function* () {
        const assistants = yield* Assistants.Assistants;
        const scout = yield* assistants.create({ name: "Scout" });
        const runThread = "thread-wren-run";
        setRunThreads(Number.MAX_SAFE_INTEGER, [
          { threadId: runThread, assistantId: wren.id, scheduleId: "schedule-1", instructions: "" },
        ]);
        const enabledWhen = Context.getOrUndefined(
          MakeAssistantToolkit.tools.make_assistant.annotations,
          McpSchema.EnabledWhen,
        )!;
        const offeredIn = (threadId: string) =>
          Effect.sync(() =>
            enabledWhen({
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "test", version: "1" },
            }),
          ).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, {
              thread: {
                threadId: ThreadId.make(threadId),
                providerSessionId: "session",
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              },
            } as unknown as McpInvocationContext.McpInvocationScope),
          );
        assert.isTrue(yield* offeredIn(wren.threadId));
        for (const elsewhere of [scout.threadId!, runThread, "thread-other-chat"]) {
          assert.isFalse(yield* offeredIn(elsewhere));
          const asked = person("accepted");
          const error = yield* Effect.flip(make(elsewhere, deals, asked.ask));
          assert.include(error.message, "only in the default assistant's own conversation");
          assert.deepEqual(asked.shown, []);
        }
        assert.deepEqual(
          (yield* others(wren.id)).map((assistant) => assistant.name),
          ["Scout"],
        );
      }).pipe(Effect.ensuring(Effect.sync(clearRunThreads))),
    ),
  );
});

describe("the approval", () => {
  const launch = {
    modelSelection: HAIKU,
    runtimeMode: "approval-required",
    interactionMode: "default",
    agentName: "Claude",
    modelName: "Claude Haiku 5.5",
    shellFollowsReach: true,
  } as const;
  const cardFor = (input: MakeAssistantInput) => {
    const proposal = normalizeProposal(input);
    if (!("ok" in proposal)) return assert.fail(`refused: ${proposal.refused}`);
    return renderApproval(
      freezePlan({ proposal: proposal.ok, launch, firstRuns: [] }),
      "ABC234",
      "UTC",
    ).split("\n");
  };

  it("says in plain words when it may only read the company's tools, and asks for that by name", () => {
    const read = { ...deals, patchy: "read", mcpServers: {}, schedules: [] };
    const lines = cardFor(read);
    assert.include(lines, "It can read your company's tools but not change anything.");
    assert.notInclude(lines.join("\n"), "Of the other servers");
    assert.include(
      cardFor({ ...read, patchy: "all" }),
      "It can read and change your company's tools.",
    );
    assert.include(cardFor({ ...read, patchy: "off" }), "It doesn't use your company's tools.");
    assert.notInclude(cardFor(read), SHELL_KEEPS_PATCHY);
    // On an agent whose shell keeps the signed-in patchy command, the card says what still can.
    const onPi = (input: MakeAssistantInput) => {
      const proposal = normalizeProposal(input);
      if (!("ok" in proposal)) return assert.fail("refused");
      const plan = { proposal: proposal.ok, launch: { ...launch, shellFollowsReach: false } };
      return renderApproval(freezePlan({ ...plan, firstRuns: [] }), "ABC234", "UTC").split("\n");
    };
    assert.include(onPi(read), SHELL_KEEPS_PATCHY);
    assert.include(onPi({ ...read, patchy: "off" }), SHELL_KEEPS_PATCHY);
    assert.notInclude(onPi({ ...read, patchy: "all" }), SHELL_KEEPS_PATCHY);
    // What the person approves carries the level, so a yes counts only for that level.
    const plan = (patchy: string) => {
      const proposal = normalizeProposal({ ...read, patchy });
      if (!("ok" in proposal)) return assert.fail("refused");
      return planState(freezePlan({ proposal: proposal.ok, launch, firstRuns: [] }));
    };
    assert.notEqual(plan("read"), plan("all"));
  });

  it("refuses a level it doesn't know, Patchy said twice differently, and Patchy unconnected", () => {
    const refused = (input: MakeAssistantInput) => {
      const proposal = normalizeProposal(input);
      return "refused" in proposal ? proposal.refused : undefined;
    };
    assert.include(refused({ ...deals, patchy: "write" }), '"read", "all" or "off"');
    assert.include(
      refused({ ...deals, patchy: "read", mcpServers: { patchy: true } }),
      "Say it once",
    );
    assert.isUndefined(refused({ ...deals, patchy: "all", mcpServers: { patchy: true } }));
    const proposal = normalizeProposal({ ...deals, patchy: "read" });
    if (!("ok" in proposal)) return assert.fail("refused");
    const facts = { assistants: 1, servers: ["github", "notes"], now: NOW };
    assert.include(refusalFor(proposal.ok, facts), "Patchy isn't connected");
    assert.isUndefined(
      refusalFor(proposal.ok, { ...facts, servers: ["patchy", ...facts.servers] }),
    );
  });

  it("names Patchy, the mode in plain words and each schedule's days", () => {
    const proposal = normalizeProposal({
      ...deals,
      mcpServers: { patchy: true, github: true },
      schedules: [
        { when: { type: "fixed_time", timeOfDay: "8:30" }, instruction: "Look." },
        {
          when: { type: "fixed_time", timeOfDay: "17:00", weekdays: [0, 6] },
          instruction: "Sum up.",
        },
        {
          when: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
          instruction: "Check.",
        },
      ],
    });
    if (!("ok" in proposal)) return assert.fail("the proposal is refused");
    const plan = freezePlan({
      proposal: proposal.ok,
      launch: {
        modelSelection: HAIKU,
        runtimeMode: "full-access",
        interactionMode: "plan",
        agentName: "Claude",
        modelName: "Claude Haiku 5.5",
        shellFollowsReach: true,
      },
      firstRuns: [NOW, NOW, NOW],
    });
    const lines = renderApproval(plan, "ABC234", "UTC").split("\n");
    assert.include(
      lines,
      "Agent: Claude Haiku 5.5. Full access: it runs commands and changes files without asking. It plans before it acts.",
    );
    // A switch on for Patchy is everything; other servers are listed apart.
    assert.include(lines, "It can read and change your company's tools.");
    assert.include(lines, "Of the other servers Patchy adds, it uses: github.");
    const first = "Monday, 30 November 2026 at 10:00 (UTC, UTC+00:00)";
    assert.deepEqual(
      lines.filter((line) => line.startsWith("Schedule")),
      [
        `Schedule 1: Every day at 08:30. First run: ${first}.`,
        `Schedule 2: Weekends at 17:00. First run: ${first}.`,
        `Schedule 3: Mondays and Wednesdays at 09:00. First run: ${first}.`,
      ],
    );
    assert.equal(lines.at(-1), "Reference: ABC234");
  });
});
