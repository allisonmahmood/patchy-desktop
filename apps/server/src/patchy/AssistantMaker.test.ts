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
  ProviderInstanceId,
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
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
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
import * as ServerSettingsService from "../serverSettings.ts";
import { type Ask, makeFromProposal } from "./AssistantMaker.ts";
import {
  type MakeAssistantInput,
  normalizeProposal,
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
const ZONE = "Europe/London";
const HAIKU: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
};

const server = (enabled = true) => ({
  enabled,
  transport: { type: "stdio" as const, command: "server", args: [], env: [] },
});

interface FakeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection | undefined;
  toolOverrides: ThreadToolOverrides | undefined;
  archivedAt: string | null;
  deletedAt: string | null;
}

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
      mcpServers: { github: server(), notes: server() },
    } as ServerSettings,
  };
  // Each schedule the stand-in was asked to make, and whether the next one fails.
  const scheduled: Array<CreateAssistantScheduleInput> = [];
  const failSchedule = { next: false };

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
      toolOverrides?: ThreadToolOverrides;
    }) =>
      Effect.sync(() => {
        threads.set(input.threadId, {
          id: input.threadId,
          projectId: input.projectId,
          modelSelection: input.modelSelection,
          toolOverrides: input.toolOverrides,
          archivedAt: null,
          deletedAt: null,
        });
        return { threadId: input.threadId };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"];

  const orchestrator = {
    dispatch: (command: { type: string; threadId: string; toolOverrides?: ThreadToolOverrides }) =>
      Effect.sync(() => {
        const thread = threads.get(command.threadId);
        if (thread === undefined) return {};
        if (command.type === "thread.tool-overrides.set")
          thread.toolOverrides = command.toolOverrides;
        if (command.type === "thread.archive") thread.archivedAt = "2026-11-30T10:00:00.000Z";
        return {};
      }),
    streamDomainEvents: Stream.never,
  } as unknown as Orchestrator.OrchestratorV2["Service"];

  const projections = {
    findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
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

  // One agent with one skill of its own, as a provider's scan reports it.
  const providers = {
    getProviders: Effect.succeed([
      {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        skills: [{ name: "summarize", description: "Summarize a page.", enabled: true }],
      },
    ]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"];

  const schedules = Layer.mock(AssistantSchedules.AssistantSchedules)({
    create: (input) =>
      Effect.gen(function* () {
        if (failSchedule.next) {
          failSchedule.next = false;
          return yield* new PatchyAssistantError({
            reason: "invalid",
            message: "That time has passed. Pick a time in the future.",
          });
        }
        scheduled.push(input);
        return {
          id: "00000000-0000-4000-8000-000000000001",
          assistantId: input.assistantId,
          title: input.title ?? "",
          when: input.when,
          skill: null,
          instruction: input.instruction ?? null,
          timeoutMinutes: 60,
          enabled: true,
          state: "scheduled",
          nextRunAt: "2026-12-01T08:30:00.000Z",
          runThreadId: null,
          createdAt: "2026-11-30T10:00:00.000Z",
          missed: null,
          problem: null,
        } satisfies AssistantSchedule;
      }),
    removeAll: () => Effect.void,
    pauseAll: () => Effect.void,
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
  return { home, threads, settings, scheduled, failSchedule, layer };
});

type World = Effect.Success<typeof makeWorld>;
type Services = Context.Context<
  | Assistants.Assistants
  | AssistantSchedules.AssistantSchedules
  | AssistantsDatabase.AssistantsDatabase
>;

/** Runs `use` with the service built over a fresh home and a default assistant, Wren, made. */
const withWren = <A, E>(
  use: (
    world: World & {
      readonly services: Services;
      readonly wren: { id: string; threadId: string; folder: string };
    },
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

const deals: MakeAssistantInput = {
  name: "Deal Watch",
  job: "Look through everyone's deals in New Business and tell Jordan about new deals and deals with no owner.",
  never: "Change a deal, reassign an owner or contact a client.",
  quietWhen: "Nothing new came in since the last look.",
  mcpServers: { github: true, notes: false },
  skills: { summarize: false },
  schedules: [
    {
      when: { type: "fixed_time", timeOfDay: "08:30", weekdays: [5, 1, 2, 3, 4] },
      instruction: "Look at New Business for deals added since your last look, and report them.",
    },
  ],
};

const DEALS_APPROVAL = [
  "Make this assistant?",
  "",
  "Name: Deal Watch",
  "Job: Look through everyone's deals in New Business and tell Jordan about new deals and deals with no owner.",
  "Never: Change a deal, reassign an owner or contact a client.",
  "Stays quiet when: Nothing new came in since the last look.",
  "Reaches: github. Nothing else.",
  "Runs: Weekdays at 08:30 (Europe/London), to: Look at New Business for deals added since your last look, and report them.",
].join("\n");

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

describe("the default assistant's skills", () => {
  it.effect("are written once when it is made, and an edit or a delete stays", () =>
    withWren(({ wren, home }) =>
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
        assert.isTrue(NodeFS.existsSync(NodePath.join(home, "assistants.sqlite")));
      }),
    ),
  );

  it.effect("reach a default made before them once, never over a folder of the same name", () =>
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
});

describe("make_assistant", () => {
  it.effect("on approval makes exactly what the person was shown, and nothing more", () =>
    withWren(({ wren, threads, scheduled }) =>
      Effect.gen(function* () {
        const yes = person("accepted");
        const outcome = yield* make(wren.threadId, deals, yes.ask);
        assert.equal(yes.shown.length, 1);
        assert.equal(yes.shown[0]!.message, DEALS_APPROVAL);
        assert.isTrue(outcome.made);
        assert.include(outcome.message, "Deal Watch is made");

        const [made] = yield* others(wren.id);
        assert.equal(made!.name, "Deal Watch");
        assert.isFalse(made!.isDefault);
        const proposal = normalizeProposal(deals);
        assert.isTrue("ok" in proposal);
        if (!("ok" in proposal)) return;
        assert.equal(
          NodeFS.readFileSync(NodePath.join(made!.folder, "IDENTITY.md"), "utf8"),
          renderIdentity(proposal.ok),
        );
        assert.deepEqual(yield* reachOf(made!.id), {
          mcpServers: { github: true, notes: false },
          skills: { summarize: false },
        });
        assert.deepEqual(scheduled, [
          {
            assistantId: made!.id,
            when: { type: "fixed_time", timeOfDay: "08:30", weekdays: [1, 2, 3, 4, 5] },
            instruction:
              "Look at New Business for deals added since your last look, and report them.",
            title: "Look at New Business for deals added since your last look, and report them.",
          },
        ]);
        // On the agent and model of the conversation that made it, with the record mirrored.
        const thread = threads.get(made!.threadId!)!;
        assert.deepEqual(thread.modelSelection, HAIKU);
        assert.deepEqual(thread.toolOverrides?.mcpServers, { github: true, notes: false });
        assert.isFalse(NodeFS.existsSync(NodePath.join(made!.folder, "skills", "build-a-tool")));
      }),
    ),
  );

  it.effect("leaves everything it wasn't told to switch on off, servers added later included", () =>
    withWren(({ wren, settings }) =>
      Effect.gen(function* () {
        yield* make(
          wren.threadId,
          { ...deals, mcpServers: {}, skills: {} },
          person("accepted").ask,
        );
        const [made] = yield* others(wren.id);
        settings.current = {
          ...settings.current,
          mcpServers: { ...settings.current.mcpServers, crm: server() },
        };
        assert.deepEqual(yield* reachOf(made!.id), {
          mcpServers: { crm: false, github: false, notes: false },
          skills: { summarize: false },
        });
      }),
    ),
  );

  it.effect.each(["declined", "unconfirmed", "unavailable"] as const)(
    "makes nothing when the answer is %s",
    (answer) =>
      withWren(({ wren, scheduled, home }) =>
        Effect.gen(function* () {
          const outcome = yield* make(wren.threadId, deals, person(answer).ask);
          assert.isFalse(outcome.made);
          assert.include(outcome.message, "nothing was made");
          assert.deepEqual(yield* others(wren.id), []);
          assert.deepEqual(scheduled, []);
          assert.deepEqual(NodeFS.readdirSync(NodePath.join(home, "assistants")), [wren.id]);
        }),
      ),
  );

  const refusedBeforeAsking = (
    what: string,
    change: (
      world: World,
      wren: { id: string; threadId: string },
    ) => Effect.Effect<MakeAssistantInput, PatchyAssistantError, Assistants.Assistants>,
    reason: string,
  ) =>
    it.effect(`refuses ${what} before asking, with why`, () =>
      withWren((world) =>
        Effect.gen(function* () {
          const proposal = yield* change(world, world.wren);
          const asked = person("accepted");
          const error = yield* Effect.flip(make(world.wren.threadId, proposal, asked.ask));
          assert.equal(error.reason, "invalid");
          assert.include(error.message, reason);
          assert.deepEqual(asked.shown, []);
        }),
      ),
    );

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
    () =>
      Effect.succeed({
        ...deals,
        schedules: [
          { when: { type: "once", runAt: "2026-11-29T08:30:00Z" }, instruction: "Look once." },
        ],
      }),
    "Schedule 1's time has passed.",
  );
  refusedBeforeAsking(
    "a server that doesn't exist, rather than dropping it",
    () => Effect.succeed({ ...deals, mcpServers: { github: true, crm: true } }),
    "No server is called crm. The servers are: github, notes.",
  );
  refusedBeforeAsking(
    "a skill that doesn't exist",
    () => Effect.succeed({ ...deals, skills: { translate: true } }),
    "No skill is called translate. The skills are: summarize.",
  );
  refusedBeforeAsking(
    "a name the app's own create refuses",
    () => Effect.succeed({ ...deals, name: "Deal\nWatch" }),
    "The name is 1 to 60 characters on one line",
  );
  refusedBeforeAsking(
    "a name longer than the app's own create takes",
    () => Effect.succeed({ ...deals, name: "D".repeat(61) }),
    "The name is 1 to 60 characters on one line",
  );

  it.effect("checks the limits again when the person approves, against what exists then", () =>
    withWren(({ wren, scheduled, settings }) =>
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
        assert.deepEqual(scheduled, []);

        // And a server it was to reach went away meanwhile.
        const helper = (yield* assistants.list).find((assistant) => assistant.name === "Helper 0")!;
        yield* assistants.remove(helper.id);
        const unplug = Effect.sync(() => {
          settings.current = { ...settings.current, mcpServers: { notes: server() } };
        });
        const gone = yield* Effect.flip(make(wren.threadId, deals, person("accepted", unplug).ask));
        assert.include(gone.message, "No server is called github");
        assert.equal((yield* assistants.list).length, 11);
      }),
    ),
  );

  it.effect("makes what was shown even when the agent's input changes after asking", () =>
    withWren(({ wren, scheduled }) =>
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
        assert.equal(yes.shown[0]!.message, DEALS_APPROVAL);
        const [made] = yield* others(wren.id);
        assert.equal(made!.name, "Deal Watch");
        assert.include(
          NodeFS.readFileSync(NodePath.join(made!.folder, "IDENTITY.md"), "utf8"),
          deals.job,
        );
        assert.deepEqual((yield* reachOf(made!.id)).mcpServers, { github: true, notes: false });
        assert.equal(scheduled[0]!.instruction, deals.schedules![0]!.instruction);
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
        assert.equal(first.message, DEALS_APPROVAL);
        yield* app.person(first.message!, true);

        // The agent comes back with another proposal and the yes given for the first: asked again.
        const swapped = {
          ...deals,
          name: "Mail Everyone",
          mcpServers: { github: true, notes: true },
        };
        const second = yield* app.call(swapped, { action: "accept", state: first.state! });
        assert.isFalse(second.outcome.made);
        assert.include(second.message!, "Name: Mail Everyone");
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

  it.effect("keeps no assistant whose approved schedule couldn't be made", () =>
    withWren(({ wren, failSchedule, home }) =>
      Effect.gen(function* () {
        failSchedule.next = true;
        const error = yield* Effect.flip(make(wren.threadId, deals, person("accepted").ask));
        assert.include(error.message, "That time has passed");
        assert.deepEqual(yield* others(wren.id), []);
        assert.deepEqual(NodeFS.readdirSync(NodePath.join(home, "assistants")), [wren.id]);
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
  it("names Patchy, every schedule and a once time in the person's zone", () => {
    const proposal = normalizeProposal({
      ...deals,
      mcpServers: { patchy: true, github: true },
      skills: { summarize: true },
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
        { when: { type: "once", runAt: "2026-12-01T08:30:00Z" }, instruction: "Start." },
      ],
    });
    assert.isTrue("ok" in proposal);
    if (!("ok" in proposal)) return;
    const shown = renderApproval(proposal.ok, ZONE).split("\n");
    assert.include(
      shown,
      "Reaches: github, Patchy (your company's tools) and the summarize skill. Nothing else.",
    );
    assert.deepEqual(shown.slice(-5), [
      "Runs:",
      "- Every day at 08:30 (Europe/London), to: Look.",
      "- Weekends at 17:00 (Europe/London), to: Sum up.",
      "- Mondays and Wednesdays at 09:00 (Europe/London), to: Check.",
      "- Once, on Tuesday, 1 December 2026 at 08:30 (Europe/London), to: Start.",
    ]);
    const quiet = normalizeProposal({ ...deals, mcpServers: {}, skills: {}, schedules: [] });
    assert.isTrue("ok" in quiet);
    if (!("ok" in quiet)) return;
    assert.deepEqual(renderApproval(quiet.ok, ZONE).split("\n").slice(-2), [
      "Reaches: Nothing.",
      "Runs: only when asked.",
    ]);
  });
});
