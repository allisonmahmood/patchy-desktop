// Patchy prototype: assistants. Each is a row in `assistants.sqlite`, a folder keyed by its id
// (`<home>/assistants/<id>/`), and one conversation: a base thread in a project rooted there. Its reach
// is the app's own record, enforced where tools resolve (AssistantRegistry.ts) and mirrored onto the
// thread; its schedules (AssistantSchedules.ts) pause when it is archived and go when it is deleted.
import type { AgentToolsList, ThreadToolOverrides } from "@patchy-desktop/contracts/agentTools";
import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@patchy-desktop/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@patchy-desktop/contracts/managedPolicy";
import { DEFAULT_MODEL } from "@patchy-desktop/contracts/model";
import { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@patchy-desktop/contracts/orchestrationV2";
import {
  ASSISTANT_FILE_MAX_BYTES,
  type Assistant,
  type AssistantFile,
  type AssistantFileName,
  type AssistantPicture,
  type AssistantPictureRef,
  type AssistantReach,
  AssistantReachLevel,
  type AssistantReset,
  type AssistantSkill,
  type CreateAssistantInput,
  PatchyAssistantError,
  PATCHY_MCP_SERVER_NAME,
  type SetAssistantReachInput,
  type UpdateAssistantInput,
} from "@patchy-desktop/contracts/patchy";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@patchy-desktop/contracts/providerPolicy";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { readImageDimensions } from "@patchy-desktop/shared/imageDimensions";
import { extractPng } from "@patchy-desktop/shared/png";
import { resolveProjectSettings } from "@patchy-desktop/shared/projectSettings";
import * as IdAllocator from "@patchy-desktop/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { providerRuntimeMode } from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ASSISTANTS_DIR,
  type AssistantContextRead,
  assistantFile,
  assistantFolder,
  regularFileSize,
  IDENTITY_FILE,
  localTimeZone,
  MEMORY_FILE,
  memoryFileMoved,
  memoryPurposeMoved,
  readAssistantContext,
  toldKeys,
  readAssistantSkills,
  renderTurnHeader,
  SKILL_FILE,
  SKILLS_DIR,
  triggerOf,
  wallClock,
} from "./AssistantContext.ts";
import { freshStartFor, type FreshStartReason, idleSince } from "./AssistantFreshStart.ts";
import {
  type Launch,
  type Plan,
  type ProposalFacts,
  refusalFor,
  renderIdentity,
} from "./AssistantProposal.ts";
import { jobOf, mentionText } from "./AssistantMentions.ts";
import { DEFAULT_ASSISTANT_SKILLS } from "./AssistantSkillSeeds.ts";
import {
  type AssistantMessage,
  type AssistantPrompt,
  type AssistantScope,
  assistantForThread,
  clearAssistants,
  contextForThread,
  overridesForReach,
  restrictReach,
  runThreadFor,
  setAssistants,
  setIntakeHook,
  setMentionHook,
  setPromptHook,
  setSavesKnowledge,
} from "./AssistantRegistry.ts";
import { hasWorkingDelegates, STILL_WORKING } from "./AssistantRunRules.ts";
import * as ConnectionGrants from "./ConnectionGrants.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { listAgentTools, routeNow, serversNow } from "./PatchyAgentTools.ts";
import {
  assistantOfThread,
  familyOf,
  knowledgeOn,
  markDetached,
  reachesPatchy,
  reachLevel,
  routeForThread,
  sessionNeedsDetach,
  setOutOfStepHook,
  shellFollowsReach,
} from "./PatchyReach.ts";
import * as PatchyAccount from "./PatchyAccount.ts";
import * as PatchyFollow from "./PatchyFollow.ts";
import type { Followed } from "./PatchyFollow.ts";
import * as PatchyAppsTools from "./PatchyAppsTools.ts";
import { readPatchyConnection } from "./PatchyConnection.ts";
import { setThreadServersLookup } from "@patchy-desktop/provider-core/server/patchy";
import { setAutoModeOnce, setRecentWindowOnce, setThreadGroupsOnce } from "./PatchyHomeDefaults.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * Agents whose sessions keep the standing instructions they started with (Claude Code pins a
 * session's system prompt); the others resend changed instructions themselves. Pi gets none yet.
 */
const PINNED_INSTRUCTIONS = new Set(["claudeAgent"]);
/** A new assistant's idle limit, 18 hours; migration 4 gave the same to those made before. */
const DEFAULT_IDLE_RESET_MINUTES = 18 * 60;

/** What a conversation is asked to launch with; the app's defaults fill in the rest. */
interface RequestedLaunch {
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}

const encodeModel = Schema.encodeSync(Schema.fromJsonString(ModelSelection));
const decodeModel = Schema.decodeUnknownSync(Schema.fromJsonString(ModelSelection));
const editedModel = (current: string | null, change: ModelSelection | null | undefined) =>
  change === undefined ? current : change === null ? null : encodeModel(change);

interface AssistantRow {
  readonly background_model_json: string | null;
  readonly background_runtime_mode: RuntimeMode | null;
  readonly watchman_model_json: string | null;
  readonly id: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly is_default: number;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly created_at: string;
  readonly archived_at: string | null;
  /** What of each file its conversation was last told about (AssistantContext's keys). */
  readonly announced_identity: string;
  readonly announced_memory: string;
  /** Idle this long, a person's next message starts a fresh session; null never. */
  readonly idle_reset_minutes: number | null;
  /** When the person asked to start fresh; the run of their next message clears it. */
  readonly fresh_start_armed_at: string | null;
}

const notFound = (id: string) =>
  new PatchyAssistantError({ reason: "not_found", message: `No assistant has the id ${id}.` });

const describe = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : String(cause);

const failed = (what: string) => (cause: unknown) =>
  new PatchyAssistantError({ reason: "failed", message: `${what}: ${describe(cause)}` });

/**
 * What the person calls each editable file, for the messages the profile shows: never a file name or
 * a path. What went wrong underneath is logged instead.
 */
const FILE_WORDS = {
  "IDENTITY.md": { noun: "Its instructions", is: "are" },
  "MEMORY.md": { noun: "Its memory", is: "is" },
} satisfies Record<AssistantFileName, { readonly noun: string; readonly is: string }>;

/** A failure the profile shows as `message`, with `cause` logged. */
const failedPlainly = (message: string) => (cause: unknown) =>
  Effect.logWarning(message, { cause: describe(cause) }).pipe(
    Effect.andThen(new PatchyAssistantError({ reason: "failed", message })),
  );

const TERMINAL_RUN = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);
const isAssistantError = Schema.is(PatchyAssistantError);
/** A run in one of these got its prompt to the agent; one in REFUSED_RUN may never have. */
const ACCEPTED_RUN = new Set(["running", "waiting", "completed", "interrupted"]);
const REFUSED_RUN = new Set(["failed", "cancelled", "rolled_back"]);
/** A run in one of these hasn't given the agent its prompt yet. */
const NOT_STARTED_RUN = new Set(["queued", "preparing", "starting"]);
/** Reset points kept per assistant, newest first. */
const RESETS_KEPT = 200;

const isReachLevel = Schema.is(AssistantReachLevel);
/** Connection levels by name from their rows; a level this build doesn't know reads as off. */
const levels = (
  rows: ReadonlyArray<{ readonly connection: string; readonly level: string }>,
): Readonly<Record<string, AssistantReachLevel>> =>
  Object.fromEntries(
    rows.map(({ connection, level }) => [connection, isReachLevel(level) ? level : "off"]),
  );
/** The connections an assistant's reach has levels for; Patchy is the only one so far. */
const connectionName = (name: string) =>
  name.toLowerCase() === PATCHY_MCP_SERVER_NAME ? PATCHY_MCP_SERVER_NAME : undefined;

const sameSwitches = (
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
) => {
  const a = left ?? {};
  const b = right ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) => a[key] === b[key]);
};

const sameOverrides = (left: ThreadToolOverrides | undefined, right: ThreadToolOverrides) =>
  sameSwitches(left?.mcpServers, right.mcpServers) && sameSwitches(left?.skills, right.skills);

export class Assistants extends Context.Service<
  Assistants,
  {
    readonly list: Effect.Effect<ReadonlyArray<Assistant>, PatchyAssistantError>;
    /** A conversation found gone shows `threadId: null` and is remade in the background. */
    readonly get: (id: string) => Effect.Effect<Assistant, PatchyAssistantError>;
    /** The first assistant made is the default; it starts with the bundled skills. */
    readonly create: (
      input: CreateAssistantInput,
    ) => Effect.Effect<Assistant, PatchyAssistantError>;
    /** What a proposal is checked against now: how many assistants, which servers Patchy adds. */
    readonly proposalFacts: Effect.Effect<Omit<ProposalFacts, "now">, PatchyAssistantError>;
    /** The agent, model and modes an assistant proposed from this conversation would start with. */
    readonly launchFor: (threadId: ThreadId) => Effect.Effect<Launch, PatchyAssistantError>;
    /**
     * A plan's assistant (AssistantMaker.ts), never the default: its IDENTITY.md, a row for every
     * server Patchy adds (on only if switched on), on the plan's agent, model and modes. Checked
     * again under the lifecycle lock; a refusal is `invalid`, with the reason.
     */
    readonly createProposed: (plan: Plan) => Effect.Effect<Assistant, PatchyAssistantError>;
    readonly update: (
      input: UpdateAssistantInput,
    ) => Effect.Effect<Assistant, PatchyAssistantError>;
    readonly readPicture: (
      input: AssistantPictureRef,
    ) => Effect.Effect<AssistantPicture | null, PatchyAssistantError>;
    /** Keeps the folder and the conversation's history; the conversation is archived with it. */
    readonly archive: (id: string) => Effect.Effect<Assistant, PatchyAssistantError>;
    readonly restore: (id: string) => Effect.Effect<Assistant, PatchyAssistantError>;
    /** Removes the rows and the folder; the conversation goes to the base's own archive. */
    readonly remove: (id: string) => Effect.Effect<void, PatchyAssistantError>;
    readonly readFile: (
      id: string,
      file: AssistantFileName,
    ) => Effect.Effect<AssistantFile, PatchyAssistantError>;
    readonly writeFile: (input: {
      readonly id: string;
      readonly file: AssistantFileName;
      readonly content: string;
      readonly expectedHash: string;
    }) => Effect.Effect<AssistantFile, PatchyAssistantError>;
    readonly listSkills: (
      id: string,
    ) => Effect.Effect<ReadonlyArray<AssistantSkill>, PatchyAssistantError>;
    readonly getReach: (id: string) => Effect.Effect<AssistantReach, PatchyAssistantError>;
    readonly setReach: (
      input: SetAssistantReachInput,
    ) => Effect.Effect<AssistantReach, PatchyAssistantError>;
    /** The person's next message to its conversation starts a fresh session there. */
    readonly startFresh: (id: string) => Effect.Effect<Assistant, PatchyAssistantError>;
    readonly cancelFreshStart: (id: string) => Effect.Effect<Assistant, PatchyAssistantError>;
    /** Where its conversation started fresh, oldest first: each run that did, and why. */
    readonly listResets: (
      id: string,
    ) => Effect.Effect<ReadonlyArray<AssistantReset>, PatchyAssistantError>;
    /**
     * The start-up repair. It only creates: a row's missing folder, files, project or conversation,
     * a conversation the base archived behind the record's back restored, and one default when none
     * is marked. A folder without a row is left where it is. Safe to run again.
     */
    readonly repair: Effect.Effect<void>;
    /** Done once the start-up repair has run and settled runs and settings changes are followed. */
    readonly started: Effect.Effect<void>;
    /**
     * Before a message to `threadId`: detaches its sessions if they were resolved under an earlier
     * Patchy connection (PatchyFollow.ts). Never fails; a busy thread is tried at its next message.
     */
    readonly followConnection: (threadId: string) => Effect.Effect<Followed>;
  }
>()("patchy-desktop/patchy/Assistants") {}

export const make = Effect.gen(function* () {
  const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const projects = yield* ProjectService.ProjectService;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const ids = yield* IdAllocator.IdAllocatorV2;
  // Optional, so the assistants run without schedules where none are provided (their own tests).
  const schedules = yield* Effect.serviceOption(AssistantSchedules.AssistantSchedules);
  const withSchedules = <E>(
    use: (service: AssistantSchedules.AssistantSchedules["Service"]) => Effect.Effect<void, E>,
  ) => Option.match(schedules, { onNone: () => Effect.void, onSome: use });

  const root = path.join(config.baseDir, ASSISTANTS_DIR);
  const folderOf = (id: string) => path.join(root, id);
  const withFiles = <A, E>(
    effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Digest.Digest>,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(Digest.Digest, digest),
    );

  // Every change to an assistant's existence (create and its clean-up, delete, archive, restore,
  // repair from start-up or from a read, marking the default) holds this one lock.
  const lifecycle = yield* Semaphore.make(1);
  const lifecycleStep = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    lifecycle.withPermits(1)(effect);
  // Saves through the editor, one at a time.
  const files = yield* Semaphore.make(1);
  // One reach applier per assistant, so the record it writes is always the latest it read.
  const appliers = new Map<string, Semaphore.Semaphore>();
  const applierOf = (id: string) => {
    const found = appliers.get(id);
    if (found !== undefined) return Effect.succeed(found);
    return Effect.map(Semaphore.make(1), (made) => {
      appliers.set(id, appliers.get(id) ?? made);
      return appliers.get(id)!;
    });
  };
  // Each assistant's last rendered context, published to the registry for the synchronous seams.
  const contexts = new Map<string, AssistantContextRead>();
  const strayFoldersLogged = new Set<string>();
  const backgroundRepairs = yield* FiberSet.make();
  const repairing = new Set<string>();
  // Why an assistant's last repair failed, for the client to show; cleared by one that works.
  const problems = new Map<string, string>();
  // Change lines a run carries, by run: told once that run's prompt reached the agent.
  const pendingAnnouncements = new Map<
    string,
    { readonly assistantId: string; readonly keys: AssistantContextRead["keys"] }
  >();
  // Publications are numbered when they start, so one that finishes late can't step back.
  let publication = 0;

  const dbFailed = failed("Patchy's assistants database could not be read or written");
  const rows =
    sql<AssistantRow>`SELECT * FROM assistants ORDER BY is_default DESC, created_at, id`.pipe(
      Effect.mapError(dbFailed),
    );
  const findRow = (id: string) =>
    sql<AssistantRow>`SELECT * FROM assistants WHERE id = ${id}`.pipe(
      Effect.mapError(dbFailed),
      Effect.map((found) => found[0]),
    );
  const requireRow = (id: string) =>
    findRow(id).pipe(
      Effect.filterOrFail(
        (row): row is AssistantRow => row !== undefined,
        () => notFound(id),
      ),
    );
  const scopesOf = (id: string) =>
    sql<{ readonly kind: "mcp" | "skill"; readonly name: string; readonly enabled: number }>`
      SELECT kind, name, enabled FROM assistant_scopes WHERE assistant_id = ${id}
    `.pipe(
      Effect.mapError(dbFailed),
      Effect.map((found) =>
        found.map((scope): AssistantScope => ({ ...scope, enabled: scope.enabled === 1 })),
      ),
    );
  const connectionsOf = (id: string) =>
    sql<{ readonly connection: string; readonly level: string }>`
      SELECT connection, level FROM assistant_connection_reach WHERE assistant_id = ${id}
    `.pipe(Effect.mapError(dbFailed), Effect.map(levels));

  /**
   * Tells the synchronous seams the current assistants, records and contexts: rows and records from
   * one read transaction, numbered before the read so a later-finishing older one is ignored.
   */
  const publish = Effect.gen(function* () {
    publication += 1;
    const version = publication;
    const [all, scopes, reach] = yield* sql
      .withTransaction(
        Effect.all([
          sql<AssistantRow>`SELECT * FROM assistants`,
          sql<{
            readonly assistant_id: string;
            readonly kind: "mcp" | "skill";
            readonly name: string;
            readonly enabled: number;
          }>`SELECT assistant_id, kind, name, enabled FROM assistant_scopes`,
          sql<{
            readonly assistant_id: string;
            readonly connection: string;
            readonly level: string;
          }>`SELECT assistant_id, connection, level FROM assistant_connection_reach`,
        ]),
      )
      .pipe(Effect.mapError(dbFailed));
    setAssistants(
      version,
      all.flatMap((row) =>
        row.thread_id === null
          ? []
          : [
              {
                id: row.id,
                isDefault: row.is_default === 1,
                threadId: row.thread_id,
                scopes: scopes
                  .filter((scope) => scope.assistant_id === row.id)
                  .map(({ kind, name, enabled }) => ({ kind, name, enabled: enabled === 1 })),
                connections: levels(reach.filter((entry) => entry.assistant_id === row.id)),
                context: contexts.get(row.id)?.text ?? "",
                savingContext: contexts.get(row.id)?.savingText,
              },
            ],
      ),
    );
  });

  /**
   * Whether an assistant can save to the company's knowledge on this thread, its conversation or a
   * run's, so facts go there and not its file: signed in, on an agent that gets Patchy, with
   * everything allowed. Its own file, whenever that can't be read. The thread's instructions follow.
   */
  const savesKnowledge = Effect.fn("Assistants.savesKnowledge")(
    function* (threadId: string) {
      if (!knowledgeOn()) return false;
      const thread = yield* projections.getThread(ThreadId.make(threadId));
      const route = routeNow(yield* settingsService.getSettings, {
        ...thread,
        providerInstanceId: thread.modelSelection.instanceId,
      });
      return route === "native" || route === "door-all";
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.orElseSucceed(() => false),
        Effect.tap((saves) => Effect.sync(() => setSavesKnowledge(threadId, saves))),
      ),
  );

  /** Reads an assistant's files, bounded, and publishes its context. Never fails. */
  const refreshContext = (row: AssistantRow) =>
    withFiles(readAssistantContext(root, row)).pipe(
      Effect.tap((read) => Effect.sync(() => contexts.set(row.id, read))),
      Effect.tap(() => publish),
      Effect.asSome,
      Effect.catchCause((cause) =>
        Effect.logWarning("An assistant's files could not be read", {
          assistantId: row.id,
          cause,
        }).pipe(Effect.as(Option.none<AssistantContextRead>())),
      ),
    );

  const toAssistant = (row: AssistantRow, threadPresent = true): Assistant => ({
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    isDefault: row.is_default === 1,
    threadId: row.thread_id === null || !threadPresent ? null : ThreadId.make(row.thread_id),
    folder: folderOf(row.id),
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    problem: problems.get(row.id) ?? null,
    idleResetMinutes: row.idle_reset_minutes,
    backgroundRuntimeMode: row.background_runtime_mode,
    backgroundModelSelection:
      row.background_model_json === null ? null : decodeModel(row.background_model_json),
    watchmanModelSelection:
      row.watchman_model_json === null ? null : decodeModel(row.watchman_model_json),
    freshStartArmed: row.fresh_start_armed_at !== null,
  });

  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const settings = settingsService.getSettings.pipe(
    Effect.mapError(failed("Patchy's settings could not be read")),
  );
  const commandId = (row: AssistantRow, what: string) =>
    Effect.map(random.uuidV4(), (nonce) =>
      CommandId.make(`patchy-assistant:${row.id}:${what}:${nonce}`),
    );

  /** Makes what is missing of an assistant's folder, checking each parent before making a child. */
  const ensureFolder = Effect.fn("Assistants.ensureFolder")(function* (id: string) {
    yield* fs.makeDirectory(root, { recursive: true });
    if (!(yield* fs.exists(folderOf(id)))) yield* fs.makeDirectory(folderOf(id));
    const folder = yield* withFiles(assistantFolder(root, id));
    const skills = path.join(folder, SKILLS_DIR);
    const skillsIsLink = yield* fs.readLink(skills).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (
      skillsIsLink ||
      ((yield* fs.exists(skills)) && (yield* fs.stat(skills)).type !== "Directory")
    ) {
      return yield* new PatchyAssistantError({
        reason: "failed",
        message: `${skills} is not a plain folder, so Patchy won't use it.`,
      });
    }
    if (!(yield* fs.exists(skills))) yield* fs.makeDirectory(skills);
    for (const file of [IDENTITY_FILE, MEMORY_FILE]) {
      const target = yield* withFiles(assistantFile(root, id, file));
      if (!(yield* fs.exists(target))) yield* fs.writeFileString(target, "");
    }
  });

  /**
   * Writes the default assistant's bundled skills (AssistantSkillSeeds.ts) once, and marks that in
   * `applied_defaults` when all are in place: one the person later edits or deletes stays so. Run at
   * its creation and by the start-up repair, so a default made before them, or seeding a stop cut
   * short, gets them. A skill already there (its SKILL.md, or a symlink) is never written over.
   */
  const seedSkillsOnce = Effect.fn("Assistants.seedSkillsOnce")(function* (id: string) {
    const mark = `assistant_skills:${id}`;
    const marked = yield* sql`SELECT 1 FROM applied_defaults WHERE name = ${mark}`.pipe(
      Effect.mapError(dbFailed),
    );
    if (marked.length > 0) return;
    yield* Effect.gen(function* () {
      const skills = path.join(yield* withFiles(assistantFolder(root, id)), SKILLS_DIR);
      for (const seed of DEFAULT_ASSISTANT_SKILLS) {
        const target = path.join(skills, seed.slug);
        const file = path.join(target, SKILL_FILE);
        const isLink = (candidate: string) =>
          fs.readLink(candidate).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        if ((yield* isLink(target)) || (yield* fs.exists(file)) || (yield* isLink(file))) continue;
        yield* fs.makeDirectory(target, { recursive: true });
        // Written beside it and renamed into place, so a stop never leaves half a skill.
        const temporary = `${file}.${yield* random.uuidV4()}.tmp`;
        yield* fs.writeFileString(temporary, seed.text);
        yield* fs.rename(temporary, file);
      }
    }).pipe(Effect.mapError(failed("The default assistant's skills could not be written")));
    yield* sql`INSERT INTO applied_defaults (name, applied_at) VALUES (${mark}, ${yield* now})`.pipe(
      Effect.mapError(dbFailed),
    );
  });

  const hashOf = (content: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(content))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  /** A whole file for the editor: a plain file inside the folder, at most ASSISTANT_FILE_MAX_BYTES. */
  const readEditable = (target: string, file: AssistantFileName) =>
    Effect.scoped(
      Effect.gen(function* () {
        const words = FILE_WORDS[file];
        if (!(yield* fs.exists(target))) return "";
        const size = yield* withFiles(regularFileSize(target)).pipe(
          Effect.catch(
            failedPlainly(`${words.noun} ${words.is} not a plain file Patchy can open.`),
          ),
        );
        const handle = yield* fs.open(target, { flag: "r" });
        if (size > ASSISTANT_FILE_MAX_BYTES) {
          return yield* new PatchyAssistantError({
            reason: "failed",
            message: `${words.noun} ${words.is} larger than ${ASSISTANT_FILE_MAX_BYTES / 1024} KB, too large to edit here.`,
          });
        }
        const bytes = yield* handle.readAlloc(size);
        return new TextDecoder().decode(Option.getOrElse(bytes, () => new Uint8Array()));
      }),
    );

  const knownTools = Effect.fn("Assistants.knownTools")(function* (
    row: Pick<AssistantRow, "id" | "project_id">,
    thread: OrchestrationV2AppThread | null,
  ): Effect.fn.Return<AgentToolsList, PatchyAssistantError> {
    return listAgentTools({
      settings: yield* settings,
      projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
      overrides: undefined,
      providers: yield* providers.getProviders,
      cwd: folderOf(row.id),
      thread:
        thread === null
          ? undefined
          : { id: thread.id, providerInstanceId: thread.providerInstanceId },
    });
  });

  const desiredOverrides = Effect.fn("Assistants.desiredOverrides")(function* (
    row: AssistantRow,
    thread: OrchestrationV2AppThread | null,
  ) {
    const tools = yield* knownTools(row, thread);
    return overridesForReach({
      current: thread?.toolOverrides,
      scopes: yield* scopesOf(row.id),
      connections: yield* connectionsOf(row.id),
      knownServers: tools.mcpServers.map((server) => server.name),
      isDefault: row.is_default === 1,
    });
  });

  const findThread = (threadId: string | null) =>
    threadId === null
      ? Effect.succeed(null)
      : projections.findThread(ThreadId.make(threadId)).pipe(
          Effect.mapError(failed("The conversation could not be read")),
          Effect.map((thread) => (thread === null || thread.deletedAt !== null ? null : thread)),
        );

  /** What a conversation launches with: what was asked for, else the app's defaults. */
  const launchSettingsFor = Effect.fn("Assistants.launchSettingsFor")(function* (
    projectId: ProjectId | null,
    requested: RequestedLaunch | undefined,
  ) {
    const resolved = resolveProjectSettings(yield* settings, projectId).settings;
    return {
      modelSelection:
        requested?.modelSelection ??
        resolved.defaultModelSelection ??
        ({ instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL } as const),
      runtimeMode: requested?.runtimeMode ?? resolved.defaultRuntimeMode,
      interactionMode: requested?.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
    };
  });

  /**
   * Makes what is gone of an assistant's project and conversation, through the base's services. The
   * thread's id is chosen by the base's allocator, recorded and published before the launch, so no
   * session of it resolves as an ordinary thread; after a crash that same id is launched next time.
   */
  const ensureConversation = Effect.fn("Assistants.ensureConversation")(function* (
    row: AssistantRow,
    requested?: RequestedLaunch,
  ) {
    let current = row;
    const project =
      current.project_id === null
        ? Option.none()
        : yield* projects
            .getById(ProjectId.make(current.project_id))
            .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) {
      const { project: made } = yield* projects
        .bootstrap({
          commandId: CommandId.make(
            `patchy-assistant:${row.id}:project:${current.project_id ?? "first"}`,
          ),
          projectId: ProjectId.make(yield* random.uuidV4()),
          title: row.name,
          workspaceRoot: folderOf(row.id),
        })
        .pipe(Effect.mapError(failed("The assistant's folder could not be registered")));
      yield* sql`UPDATE assistants SET project_id = ${made.id} WHERE id = ${row.id}`.pipe(
        Effect.mapError(dbFailed),
      );
      // A thread id recorded for the old project, and never launched, isn't reused.
      current = { ...current, project_id: made.id, thread_id: null };
    } else if (project.value.archivedAt != null) {
      yield* projects
        .update({
          commandId: yield* commandId(row, "restore-project"),
          projectId: project.value.id,
          archived: false,
        })
        .pipe(Effect.mapError(failed("The assistant's folder could not be restored")));
    }
    const recorded =
      current.thread_id === null
        ? null
        : yield* projections
            .findThread(ThreadId.make(current.thread_id))
            .pipe(Effect.mapError(failed("The conversation could not be read")));
    if (recorded !== null && recorded.deletedAt === null) return current;
    const projectId = ProjectId.make(current.project_id!);
    // A recorded id that was never launched (a crash) is launched now; a deleted one is replaced.
    const threadId =
      current.thread_id !== null && recorded === null
        ? ThreadId.make(current.thread_id)
        : yield* ids.allocate
            .thread({ projectId })
            .pipe(Effect.mapError(failed("The assistant's conversation could not be named")));
    if (threadId !== current.thread_id) {
      yield* sql`UPDATE assistants SET thread_id = ${threadId} WHERE id = ${row.id}`.pipe(
        Effect.mapError(dbFailed),
      );
      current = { ...current, thread_id: threadId };
    }
    yield* publish;
    const { modelSelection, runtimeMode, interactionMode } = yield* launchSettingsFor(
      projectId,
      requested,
    );
    yield* threadLaunch
      .launch({
        commandId: CommandId.make(`patchy-assistant:${row.id}:thread:${threadId}`),
        threadId,
        projectId,
        title: row.name,
        titleRenamed: true,
        modelSelection,
        runtimeMode,
        interactionMode,
        toolOverrides: yield* desiredOverrides(current, null),
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("The assistant's conversation could not be made")));
    return current;
  });

  /**
   * The conversation and the threads of its family a session was resolved for (workers, forks, side
   * chats): those that may hold a live session. Run threads start a fresh session each run, so they
   * aren't here: a scheduled run already in flight finishes with what it had.
   */
  const reachThreads = Effect.fn("Assistants.reachThreads")(function* (row: AssistantRow) {
    const conversation = yield* findThread(row.thread_id);
    if (conversation === null) return [];
    const family = yield* Effect.forEach(
      familyOf(row.id).filter((id) => id !== conversation.id && runThreadFor(id) === undefined),
      (id) => findThread(id),
    );
    return [
      conversation,
      ...family.filter(
        (thread): thread is OrchestrationV2AppThread =>
          thread !== null && thread.archivedAt === null,
      ),
    ];
  });

  // Mirrors the record onto the conversation's and its family's overrides; a changed override is how
  // the base detaches an idle session. A session on the other side of everything is detached whatever
  // the stored switch says (flipped and set back if it already reads right). A busy thread refuses
  // until a run settles; one applier per assistant, so an older write never lands last.
  const applyReach = Effect.fn("Assistants.applyReach")(function* (id: string) {
    const applier = yield* applierOf(id);
    return yield* applier.withPermits(1)(
      Effect.gen(function* () {
        const row = yield* findRow(id);
        if (row === undefined || row.archived_at !== null) return false;
        const threads = yield* reachThreads(row);
        if (threads.length === 0) return false;
        const mirrored = yield* Effect.forEach(threads, (thread) =>
          Effect.gen(function* () {
            const desired = yield* desiredOverrides(row, thread);
            const stale = sessionNeedsDetach(thread.id, reachLevel(thread));
            const same = sameOverrides(thread.toolOverrides, desired);
            if (same && !stale) return true;
            const flipped = {
              ...desired,
              mcpServers: {
                ...desired.mcpServers,
                [PATCHY_MCP_SERVER_NAME]: !(desired.mcpServers?.[PATCHY_MCP_SERVER_NAME] ?? true),
              },
            };
            return yield* Effect.forEach(same ? [flipped, desired] : [desired], (toolOverrides) =>
              Effect.flatMap(commandId(row, "reach"), (id) =>
                orchestrator.dispatch({
                  type: "thread.tool-overrides.set",
                  commandId: id,
                  threadId: thread.id,
                  toolOverrides,
                }),
              ),
            ).pipe(
              Effect.tap(() => Effect.sync(() => markDetached(thread.id))),
              Effect.as(true),
              Effect.catch((cause) =>
                Effect.logInfo("An assistant's reach waits for a thread to settle", {
                  assistantId: id,
                  threadId: thread.id,
                  cause: describe(cause),
                }).pipe(Effect.as(false)),
              ),
            );
          }),
        );
        return mirrored.every(Boolean);
      }),
    );
  });

  const setThreadArchived = Effect.fn("Assistants.setThreadArchived")(function* (
    row: AssistantRow,
    archived: boolean,
  ) {
    const thread = yield* findThread(row.thread_id);
    if (thread === null || (thread.archivedAt !== null) === archived) return;
    yield* orchestrator
      .dispatch({
        type: archived ? "thread.archive" : "thread.unarchive",
        commandId: yield* commandId(row, archived ? "archive" : "unarchive"),
        threadId: thread.id,
      })
      .pipe(
        Effect.mapError(
          failed(`The conversation could not be ${archived ? "archived" : "restored"}`),
        ),
      );
  });

  /**
   * Brings one assistant back in step with its row, under the lifecycle lock and from a fresh read
   * of the row, so two repairs never make two conversations. Creates only, never moves or deletes.
   * A failure is kept as the assistant's `problem` until a repair works.
   */
  const repairOne = (id: string) =>
    lifecycleStep(
      Effect.gen(function* () {
        const row = yield* findRow(id);
        if (row === undefined) return;
        yield* ensureFolder(row.id);
        if (row.is_default === 1) yield* seedSkillsOnce(row.id);
        const repaired = yield* ensureConversation(row);
        yield* setThreadArchived(repaired, repaired.archived_at !== null);
        yield* publish;
        yield* refreshContext(repaired);
        problems.delete(id);
        if (repaired.archived_at === null) yield* applyReach(repaired.id);
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          const error = Cause.squash(cause);
          problems.set(
            id,
            isAssistantError(error)
              ? error.message
              : "Its folder or conversation couldn't be repaired.",
          );
          yield* Effect.logWarning("An assistant could not be repaired", {
            assistantId: id,
            cause,
          });
        }),
      ),
      Effect.withSpan("Assistants.repairOne"),
    );

  /** A repair started from a read that found the conversation gone, at most one at a time each. */
  const repairInBackground = (id: string) =>
    repairing.has(id)
      ? Effect.void
      : Effect.sync(() => repairing.add(id)).pipe(
          Effect.andThen(
            FiberSet.run(backgroundRepairs)(
              repairOne(id).pipe(Effect.ensuring(Effect.sync(() => repairing.delete(id)))),
            ),
          ),
          Effect.asVoid,
        );

  /** The assistant as a client sees it; a conversation gone, or out of step, starts a repair. */
  const present = Effect.fn("Assistants.present")(function* (row: AssistantRow) {
    const thread = yield* findThread(row.thread_id);
    if (thread === null || (thread.archivedAt !== null) !== (row.archived_at !== null)) {
      yield* repairInBackground(row.id);
    }
    return toAssistant(row, thread !== null);
  });

  const get = (id: string) => Effect.flatMap(requireRow(id), present);

  /**
   * Makes an assistant: row, scopes, folder and conversation, all under the lifecycle lock. Without
   * `scopes` it starts with the servers known now as settings have them; a proposal passes its own,
   * its identity, and a check of what exists by then.
   */
  const makeAssistant = Effect.fn("Assistants.makeAssistant")(function* (input: {
    readonly name: string;
    readonly avatar: string | null;
    readonly launch: RequestedLaunch | undefined;
    /** Never the default, even while none is marked. */
    readonly neverDefault?: boolean;
    /** Only as the default: when one exists, nothing is made and it is answered instead. */
    readonly onlyAsDefault?: boolean;
    readonly refuse?: (facts: ProposalFacts) => string | undefined;
    readonly scopes?: (known: AgentToolsList) => ReadonlyArray<AssistantScope>;
    /** Its connections' levels; without them, as settings have Patchy (on is everything). */
    readonly connections?: Readonly<Record<string, AssistantReachLevel>>;
    /** Written as IDENTITY.md before its conversation starts. */
    readonly identity?: string;
  }) {
    const id = yield* random.uuidV4();
    const createdAt = yield* now;
    // The whole creation holds the lock, so a failed first one can't leave the next without a default.
    const made = yield* lifecycleStep(
      Effect.gen(function* () {
        const all = yield* rows;
        const hasDefault = all.some((existing) => existing.is_default === 1);
        const existingDefault = all.find((existing) => existing.is_default === 1);
        if (input.onlyAsDefault === true && existingDefault !== undefined) {
          return { row: existingDefault, existing: true };
        }
        const row: AssistantRow = {
          id,
          name: input.name,
          avatar: input.avatar,
          is_default: hasDefault || input.neverDefault === true ? 0 : 1,
          project_id: null,
          thread_id: null,
          created_at: createdAt,
          archived_at: null,
          announced_identity: "",
          announced_memory: "",
          idle_reset_minutes: DEFAULT_IDLE_RESET_MINUTES,
          // A new assistant starts with its own selection. Migrated assistants follow chat until edited.
          background_model_json: encodeModel(
            (yield* launchSettingsFor(null, input.launch)).modelSelection,
          ),
          background_runtime_mode: null,
          watchman_model_json: null,
          fresh_start_armed_at: null,
        };
        const known = yield* knownTools(row, null);
        const refusal = input.refuse?.({
          assistants: all.length,
          names: all.map((existing) => existing.name),
          servers: known.mcpServers.map((server) => server.name),
          now: DateTime.toEpochMillis(yield* DateTime.now),
        });
        if (refusal !== undefined) {
          return yield* new PatchyAssistantError({ reason: "invalid", message: refusal });
        }
        // The servers known now stay as settings have them; one that appears later follows
        // settings until the person switches it here (overridesForReach). A connection's switch
        // is its level instead.
        const scopes = (
          input.scopes?.(known) ??
          known.mcpServers.map((server): AssistantScope => ({
            kind: "mcp",
            name: server.name,
            enabled: server.settingsEnabled,
          }))
        ).filter((scope) => scope.kind !== "mcp" || connectionName(scope.name) === undefined);
        const connections =
          input.connections ??
          Object.fromEntries(
            known.mcpServers.flatMap((server) =>
              connectionName(server.name) === undefined
                ? []
                : [[server.name, server.settingsEnabled ? "all" : "off"] as const],
            ),
          );
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO assistants (id, name, avatar, is_default, created_at, idle_reset_minutes, background_model_json)
                VALUES (
                  ${row.id}, ${row.name}, ${row.avatar}, ${row.is_default}, ${row.created_at},
                  ${row.idle_reset_minutes}, ${row.background_model_json}
                )
              `;
              for (const scope of scopes) {
                yield* sql`
                  INSERT INTO assistant_scopes (assistant_id, kind, name, enabled)
                  VALUES (${row.id}, ${scope.kind}, ${scope.name}, ${scope.enabled ? 1 : 0})
                `;
              }
              for (const [connection, level] of Object.entries(connections)) {
                yield* sql`
                  INSERT INTO assistant_connection_reach (assistant_id, connection, level)
                  VALUES (${row.id}, ${connection}, ${level})
                `;
              }
            }),
          )
          .pipe(Effect.mapError(dbFailed));
        // A failure here removes what was made; a crash leaves the row, which the repair finishes.
        return yield* Effect.gen(function* () {
          yield* ensureFolder(id).pipe(
            Effect.mapError(failed("The assistant's folder could not be made")),
          );
          if (row.is_default === 1) yield* seedSkillsOnce(id);
          if (input.identity !== undefined) {
            const identity = input.identity;
            yield* withFiles(assistantFile(root, id, IDENTITY_FILE)).pipe(
              Effect.flatMap((target) => fs.writeFileString(target, identity)),
              Effect.mapError(failed("The assistant's IDENTITY.md could not be written")),
            );
          }
          return { row: yield* ensureConversation(row, input.launch), existing: false };
        }).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              yield* sql`DELETE FROM assistants WHERE id = ${id}`.pipe(Effect.ignore);
              yield* publish.pipe(Effect.ignore);
              yield* removeFolder(id).pipe(Effect.ignore);
            }),
          ),
        );
      }),
    );
    if (made.existing) return toAssistant(made.row);
    // Its conversation starts out told about the files as they are now.
    const read = yield* refreshContext(made.row);
    if (Option.isSome(read)) {
      const saves = made.row.thread_id !== null && (yield* savesKnowledge(made.row.thread_id));
      yield* markAnnounced(made.row.id, toldKeys(read.value.keys, saves));
    }
    return toAssistant(made.row);
  });

  const create = Effect.fn("Assistants.create")((input: CreateAssistantInput) =>
    makeAssistant({
      name: input.name,
      avatar: input.avatar ?? null,
      launch:
        input.modelSelection === undefined ? undefined : { modelSelection: input.modelSelection },
      onlyAsDefault: input.asDefault === true,
    }),
  );

  const proposalFacts = Effect.gen(function* () {
    const all = yield* rows;
    // A new assistant's folder doesn't exist yet; any id gives the same listing as its own would.
    const known = yield* knownTools({ id: "new", project_id: null }, null);
    return {
      assistants: all.length,
      names: all.map((row) => row.name),
      servers: known.mcpServers.map((server) => server.name),
    };
  }).pipe(Effect.withSpan("Assistants.proposalFacts"));

  const launchFor = Effect.fn("Assistants.launchFor")(function* (threadId: ThreadId) {
    const caller = yield* findThread(threadId);
    const launch = yield* launchSettingsFor(
      null,
      caller === null ? undefined : { modelSelection: caller.modelSelection },
    );
    const provider = (yield* providers.getProviders).find(
      (candidate) => candidate.instanceId === launch.modelSelection.instanceId,
    );
    return {
      ...launch,
      // An agent without the mode runs it as the base's own rule says (Supervised).
      effectiveRuntimeMode:
        provider === undefined
          ? "approval-required"
          : providerRuntimeMode(launch.runtimeMode, provider.supportedRuntimeModes),
      agentName: provider?.displayName ?? launch.modelSelection.instanceId,
      modelName:
        provider?.models.find((model) => model.slug === launch.modelSelection.model)?.name ??
        launch.modelSelection.model,
      shellFollowsReach: shellFollowsReach(yield* settings, launch.modelSelection.instanceId),
    } satisfies Launch;
  });

  const createProposed = Effect.fn("Assistants.createProposed")(function* (plan: Plan) {
    const { proposal, launch } = plan;
    return yield* makeAssistant({
      name: proposal.name,
      avatar: null,
      launch: {
        modelSelection: launch.modelSelection,
        runtimeMode: launch.runtimeMode,
        interactionMode: launch.interactionMode,
      },
      neverDefault: true,
      refuse: (facts) => refusalFor(proposal, facts),
      // Every server Patchy adds gets a row, on only where the proposal switched it on, and Patchy
      // the level it asked for. Skills are the person's own agent's and are left as for any other
      // assistant.
      scopes: (known) =>
        known.mcpServers.map((server): AssistantScope => ({
          kind: "mcp",
          name: server.name,
          enabled: proposal.mcpServers.includes(server.name),
        })),
      connections: { [PATCHY_MCP_SERVER_NAME]: proposal.patchy },
      identity: renderIdentity(proposal),
    });
  });

  const markAnnounced = (id: string, keys: AssistantContextRead["keys"]) =>
    sql`
      UPDATE assistants SET announced_identity = ${keys.identity}, announced_memory = ${keys.memory}
      WHERE id = ${id}
    `.pipe(Effect.mapError(dbFailed));

  // A stale request must never cache a replacement under the previous picture's key.
  const readPicture = Effect.fn("Assistants.readPicture")(function* ({
    id,
    avatar,
  }: AssistantPictureRef) {
    const [picture] = yield* sql<{ readonly png: Uint8Array }>`
      SELECT p.png FROM assistant_pictures p JOIN assistants a ON a.id = p.assistant_id
      WHERE a.id = ${id} AND a.avatar = ${avatar}
    `.pipe(Effect.mapError(dbFailed));
    return picture ? { png: Base64.encode(picture.png) } : null;
  });

  const prepareAvatar = Effect.fn("Assistants.prepareAvatar")(function* (
    avatar: UpdateAssistantInput["avatar"],
  ) {
    if (avatar === undefined) return undefined;
    if (avatar === null || typeof avatar === "string") return { key: avatar, png: null };
    const png = Result.getOrNull(Base64.decode(avatar.png));
    const size = png && readImageDimensions(png);
    if (
      !png ||
      !size ||
      size.width !== size.height ||
      size.width > 256 ||
      extractPng(png)?.length !== png.length
    ) {
      return yield* new PatchyAssistantError({
        reason: "invalid",
        message: "Invalid assistant picture.",
      });
    }
    const hash = yield* digest
      .digest(Digest.sha256, png)
      .pipe(Effect.map(Hex.encode), Effect.orDie);
    return { key: `png:${hash}`, png };
  });

  const update = Effect.fn("Assistants.update")(function* (input: UpdateAssistantInput) {
    if (input.backgroundRuntimeMode != null) {
      const denial = managedRuntimeModeDenial(
        settingsService.managedPolicy,
        input.backgroundRuntimeMode,
      );
      if (denial) return yield* new PatchyAssistantError({ reason: "invalid", message: denial });
    }
    const avatar = yield* prepareAvatar(input.avatar);
    // Read under the same transaction so a concurrent rename cannot put back a stale picture key.
    const row = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* requireRow(input.id);
          const key = avatar === undefined ? current.avatar : avatar.key;
          const idle =
            input.idleResetMinutes === undefined
              ? current.idle_reset_minutes
              : input.idleResetMinutes;
          yield* sql`
            UPDATE assistants
            SET name = ${input.name ?? current.name}, avatar = ${key}, idle_reset_minutes = ${idle},
                background_model_json = ${editedModel(current.background_model_json, input.backgroundModelSelection)},
                background_runtime_mode = ${input.backgroundRuntimeMode === undefined ? current.background_runtime_mode : input.backgroundRuntimeMode},
                watchman_model_json = ${editedModel(current.watchman_model_json, input.watchmanModelSelection)}
            WHERE id = ${current.id}
          `;
          if (avatar?.png) {
            yield* sql`
              INSERT INTO assistant_pictures (assistant_id, png) VALUES (${current.id}, ${avatar.png})
              ON CONFLICT (assistant_id) DO UPDATE SET png = excluded.png
            `;
          } else if (avatar !== undefined) {
            yield* sql`DELETE FROM assistant_pictures WHERE assistant_id = ${current.id}`;
          }
          return current;
        }),
      )
      .pipe(Effect.mapError((error) => (isAssistantError(error) ? error : dbFailed(error))));
    if (input.backgroundModelSelection !== undefined || input.backgroundRuntimeMode !== undefined) {
      yield* withSchedules((service) => service.syncModels(row.id));
    }
    const name = input.name ?? row.name;
    if (name !== row.name) {
      yield* refreshContext({ ...row, name });
      // The conversation and its project carry the name too; a failure here only leaves an old title.
      const thread = yield* findThread(row.thread_id);
      if (thread !== null) {
        yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: yield* commandId(row, "rename"),
            threadId: thread.id,
            title: name,
          })
          .pipe(Effect.ignoreCause({ log: true, message: "An assistant's thread kept its title" }));
      }
      if (row.project_id !== null) {
        yield* projects
          .update({
            commandId: yield* commandId(row, "rename-project"),
            projectId: ProjectId.make(row.project_id),
            title: name,
          })
          .pipe(
            Effect.ignoreCause({ log: true, message: "An assistant's project kept its title" }),
          );
      }
    }
    return yield* get(row.id);
  });

  const refuseDefault = (row: AssistantRow, action: string) =>
    row.is_default === 1
      ? Effect.fail(
          new PatchyAssistantError({
            reason: "default_assistant",
            message: `${row.name} is the default assistant: it can be renamed, but not ${action}.`,
          }),
        )
      : Effect.void;

  const archive = (id: string) =>
    lifecycleStep(
      Effect.gen(function* () {
        const row = yield* requireRow(id);
        yield* refuseDefault(row, "archived");
        // Its schedules pause after the row says archived, so none can be resumed in between; an
        // archive that failed there pauses them when asked again.
        if (row.archived_at !== null) {
          yield* withSchedules((service) => service.pauseAll(id));
          return toAssistant(row);
        }
        yield* setThreadArchived(row, true);
        const archivedAt = yield* now;
        yield* sql`UPDATE assistants SET archived_at = ${archivedAt} WHERE id = ${id}`.pipe(
          Effect.mapError(dbFailed),
        );
        yield* withSchedules((service) => service.pauseAll(id));
        return toAssistant({ ...row, archived_at: archivedAt });
      }),
    ).pipe(Effect.withSpan("Assistants.archive"));

  const restore = (id: string) =>
    lifecycleStep(
      Effect.gen(function* () {
        const row = yield* requireRow(id);
        if (row.archived_at === null) return toAssistant(row);
        yield* setThreadArchived(row, false);
        yield* sql`UPDATE assistants SET archived_at = NULL WHERE id = ${id}`.pipe(
          Effect.mapError(dbFailed),
        );
        yield* applyReach(id);
        return toAssistant({ ...row, archived_at: null });
      }),
    ).pipe(Effect.withSpan("Assistants.restore"));

  /**
   * Removes an assistant's folder: a real directory directly inside the assistants folder is
   * removed with what it holds (symlinks inside are unlinked, never followed); a symlink in its
   * place is unlinked; anything else is left where it is and logged.
   */
  const removeFolder = Effect.fn("Assistants.removeFolder")(function* (id: string) {
    const folder = folderOf(id);
    if (!UUID.test(id)) return;
    const isLink = yield* fs.readLink(folder).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (isLink) return yield* fs.remove(folder);
    if (!(yield* fs.exists(folder))) return;
    const safe = yield* withFiles(assistantFolder(root, id)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const directory = (yield* fs.stat(folder)).type === "Directory";
    if (!safe || !directory) {
      return yield* Effect.logWarning("Left an assistant's folder that isn't a plain folder", {
        folder,
      });
    }
    yield* fs.remove(folder, { recursive: true });
  });

  const remove = (id: string) =>
    lifecycleStep(
      Effect.gen(function* () {
        const row = yield* requireRow(id);
        yield* refuseDefault(row, "deleted");
        // Nothing of it may act on once it is gone: work its conversation delegated refuses the
        // delete, as work its run threads delegated does (removeAll), before anything is removed.
        const conversation = row.thread_id === null ? null : ThreadId.make(row.thread_id);
        const { subagents } =
          conversation === null
            ? { subagents: [] }
            : yield* projections
                .getThreadRecords(conversation, ["subagents"])
                .pipe(Effect.mapError(failed("The conversation could not be read")));
        if (hasWorkingDelegates(subagents)) {
          return yield* new PatchyAssistantError({ reason: "busy", message: STILL_WORKING });
        }
        // Its run threads are asked too before anything is touched: archiving cancels what a thread
        // has queued, which couldn't be put back.
        yield* withSchedules((service) => service.refuseWhileWorking(id));
        yield* setThreadArchived(row, true);
        // Its schedules go next, their runs stopped and tasks deleted, so nothing fires for it. If
        // that fails, a conversation this delete archived is opened again; one already archived
        // with its assistant stays so.
        yield* withSchedules((service) =>
          service
            .removeAll(id)
            .pipe(
              Effect.tapError(() =>
                row.archived_at === null
                  ? setThreadArchived(row, false).pipe(Effect.ignore)
                  : Effect.void,
              ),
            ),
        );
        // Rows first: a crash before the folder goes leaves a folder without a row, which the
        // repair leaves alone rather than reviving the assistant.
        yield* sql`DELETE FROM assistants WHERE id = ${id}`.pipe(Effect.mapError(dbFailed));
        contexts.delete(id);
        problems.delete(id);
        yield* publish;
        yield* removeFolder(id).pipe(
          Effect.mapError(failed("The assistant's folder could not be removed")),
        );
      }),
    ).pipe(Effect.withSpan("Assistants.remove"));

  const editableFile = (id: string, file: AssistantFileName) =>
    withFiles(assistantFile(root, id, file)).pipe(
      Effect.catch(
        failedPlainly(
          `${FILE_WORDS[file].noun} ${FILE_WORDS[file].is} not a plain file Patchy can open.`,
        ),
      ),
    );

  const readFile = Effect.fn("Assistants.readFile")(function* (
    id: string,
    file: AssistantFileName,
  ) {
    yield* requireRow(id);
    const content = yield* readEditable(yield* editableFile(id, file), file).pipe(
      Effect.catchTags({
        PlatformError: failedPlainly(`${FILE_WORDS[file].noun} couldn't be read.`),
      }),
    );
    return { content, hash: yield* hashOf(content) };
  });

  const writeFile: Assistants["Service"]["writeFile"] = Effect.fn("Assistants.writeFile")(
    function* (input) {
      yield* requireRow(input.id);
      const words = FILE_WORDS[input.file];
      // The same limit as reading, in bytes, so nothing is saved that the editor can't open again.
      if (new TextEncoder().encode(input.content).byteLength > ASSISTANT_FILE_MAX_BYTES) {
        return yield* new PatchyAssistantError({
          reason: "invalid",
          message: `${words.noun} would be larger than ${ASSISTANT_FILE_MAX_BYTES / 1024} KB, too large to save here.`,
        });
      }
      const target = yield* editableFile(input.id, input.file);
      const staleUnless = Effect.gen(function* () {
        const currentHash = yield* hashOf(yield* readEditable(target, input.file));
        if (currentHash !== input.expectedHash) {
          return yield* new PatchyAssistantError({
            reason: "stale_file",
            message: `${words.noun} changed in the meantime, perhaps by the assistant itself. Look at the newer version before saving.`,
            currentHash,
          });
        }
      });
      return yield* files.withPermits(1)(
        Effect.gen(function* () {
          yield* staleUnless;
          // Written beside it and renamed over it, so an agent never reads half a file.
          const temporary = `${target}.${yield* random.uuidV4()}.tmp`;
          yield* fs.writeFileString(temporary, input.content);
          // Checked again just before the rename. An agent's own edit landing in that last instant
          // is still replaced; nothing short of a lock the agent honours would close it.
          yield* staleUnless.pipe(Effect.tapError(() => fs.remove(temporary).pipe(Effect.ignore)));
          yield* fs.rename(temporary, target);
          const row = yield* findRow(input.id);
          if (row !== undefined) yield* refreshContext(row);
          return { content: input.content, hash: yield* hashOf(input.content) };
        }).pipe(
          Effect.catchTags({
            PlatformError: failedPlainly(`${words.noun} couldn't be written to disk.`),
          }),
        ),
      );
    },
  );

  const listSkills = Effect.fn("Assistants.listSkills")(function* (id: string) {
    yield* requireRow(id);
    const folder = yield* withFiles(assistantFolder(root, id)).pipe(
      Effect.mapError(
        (cause) => new PatchyAssistantError({ reason: "failed", message: cause.message }),
      ),
    );
    const { skills } = yield* withFiles(readAssistantSkills(folder));
    return skills.map((skill): AssistantSkill => ({
      ...skill,
      path: path.join(folderOf(id), SKILLS_DIR, skill.slug, SKILL_FILE),
    }));
  });

  const reachOf = Effect.fn("Assistants.reachOf")(function* (row: AssistantRow) {
    const thread = yield* findThread(row.thread_id);
    const tools = yield* knownTools(row, thread);
    const scopes = yield* scopesOf(row.id);
    const connections = yield* connectionsOf(row.id);
    const scope = (kind: AssistantScope["kind"], name: string) =>
      scopes.find((entry) => entry.kind === kind && entry.name === name);
    const desired = overridesForReach({
      current: thread?.toolOverrides,
      scopes,
      connections,
      knownServers: tools.mcpServers.map((server) => server.name),
      isDefault: row.is_default === 1,
    });
    return {
      mcpServers: tools.mcpServers.map((server) => {
        if (connectionName(server.name) !== undefined) {
          const level: AssistantReachLevel =
            connections[server.name] ??
            (row.is_default === 1 && server.settingsEnabled ? "all" : "off");
          return {
            name: server.name,
            summary: server.summary,
            definedBy: server.definedBy,
            enabled: level !== "off",
            level,
          };
        }
        // Without a row of its own a server follows settings, for every assistant.
        const own = scope("mcp", server.name);
        return {
          name: server.name,
          summary: server.summary,
          definedBy: server.definedBy,
          enabled: own?.enabled ?? server.settingsEnabled,
        };
      }),
      skills: tools.skills.map((skill) => {
        const own = scope("skill", skill.name);
        return {
          name: skill.name,
          summary: skill.description ?? "",
          definedBy: "provider" as const,
          enabled: own !== undefined ? own.enabled : skill.settingsEnabled,
        };
      }),
      readOnlyCovers:
        thread !== null && !shellFollowsReach(yield* settings, thread.providerInstanceId)
          ? "patchy-tools"
          : "everything",
      // Applied once the conversation and every thread of its family carry the record, and no session
      // is left on the other side of everything from it.
      applied:
        thread !== null &&
        sameOverrides(thread.toolOverrides, desired) &&
        (yield* Effect.forEach(yield* reachThreads(row), (member) =>
          Effect.map(
            desiredOverrides(row, member),
            (wanted) =>
              sameOverrides(member.toolOverrides, wanted) &&
              !sessionNeedsDetach(member.id, reachLevel(member)),
          ),
        )).every(Boolean),
    } satisfies AssistantReach;
  });

  const getReach = Effect.fn("Assistants.getReach")(function* (id: string) {
    return yield* reachOf(yield* requireRow(id));
  });

  const setReach = Effect.fn("Assistants.setReach")(function* (input: SetAssistantReachInput) {
    const row = yield* requireRow(input.id);
    const servers = Object.entries(input.mcpServers ?? {});
    const changes = [
      ...servers
        .filter(([name]) => connectionName(name) === undefined)
        .map(([name, on]) => ["mcp", name, on] as const),
      ...Object.entries(input.skills ?? {}).map(([name, on]) => ["skill", name, on] as const),
    ];
    // A connection's switch is its level, everything or off; a level given for it wins.
    const reach = new Map<string, AssistantReachLevel>(
      servers.flatMap(([name, on]) => {
        const connection = connectionName(name);
        return connection === undefined ? [] : [[connection, on ? "all" : "off"] as const];
      }),
    );
    for (const [name, level] of Object.entries(input.connections ?? {})) {
      const connection = connectionName(name);
      if (connection === undefined) {
        return yield* new PatchyAssistantError({
          reason: "invalid",
          message: `There's no connection called ${name}. The only one is ${PATCHY_MCP_SERVER_NAME}.`,
        });
      }
      reach.set(connection, level);
    }
    // A lower level takes effect in memory before anything that can fail; a higher one only once
    // committed and published. A commit that fails takes the lowering back with it.
    const undo = restrictReach(row.id, Object.fromEntries(reach), publication);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* Effect.forEach(
            changes,
            ([kind, name, on]) => sql`
              INSERT INTO assistant_scopes (assistant_id, kind, name, enabled)
              VALUES (${row.id}, ${kind}, ${name}, ${on ? 1 : 0})
              ON CONFLICT (assistant_id, kind, name) DO UPDATE SET enabled = excluded.enabled
            `,
            { discard: true },
          );
          yield* Effect.forEach(
            reach,
            ([connection, level]) => sql`
              INSERT INTO assistant_connection_reach (assistant_id, connection, level)
              VALUES (${row.id}, ${connection}, ${level})
              ON CONFLICT (assistant_id, connection) DO UPDATE SET level = excluded.level
            `,
            { discard: true },
          );
        }),
      )
      .pipe(
        Effect.mapError(dbFailed),
        Effect.tapError(() => Effect.sync(undo)),
      );
    // Enforced from here on, whatever the mirror does next.
    yield* publish;
    yield* applyReach(row.id);
    return yield* reachOf(row);
  });

  /** One default, the oldest live assistant, when none is marked. */
  const ensureDefault = lifecycleStep(
    Effect.gen(function* () {
      const all = yield* rows;
      if (all.some((row) => row.is_default === 1)) return;
      const oldest = all
        .filter((row) => row.archived_at === null)
        .toSorted((left, right) => left.created_at.localeCompare(right.created_at))[0];
      if (oldest === undefined) return;
      yield* sql`UPDATE assistants SET is_default = 1 WHERE id = ${oldest.id}`.pipe(
        Effect.mapError(dbFailed),
      );
      yield* Effect.logWarning("Marked the oldest assistant as the default", {
        assistantId: oldest.id,
      });
    }),
  );

  /** Folders without a row are someone else's business: left where they are, logged once. */
  const logStrayFolders = Effect.fn("Assistants.logStrayFolders")(function* (
    known: ReadonlySet<string>,
  ) {
    for (const name of yield* fs.readDirectory(root)) {
      if (known.has(name) || strayFoldersLogged.has(name)) continue;
      strayFoldersLogged.add(name);
      yield* Effect.logInfo("Left a folder in the assistants folder that no assistant owns", {
        folder: path.join(root, name),
      });
    }
  });

  const repair = Effect.gen(function* () {
    yield* fs.makeDirectory(root, { recursive: true });
    yield* ensureDefault;
    const all = yield* rows;
    yield* logStrayFolders(new Set(all.map((row) => row.id)));
    yield* Effect.forEach(all, (row) => repairOne(row.id), { discard: true });
    yield* publish;
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Assistants were not repaired", cause)),
    Effect.withSpan("Assistants.repair"),
  );

  /**
   * Settles an assistant's change lines that earlier runs carried: a run whose prompt reached the
   * agent marks its files as told; one that never did (failed, cancelled) leaves them to be told
   * again; one still starting stays pending. Returns what its conversation was last told.
   */
  const settleAnnouncements = Effect.fn("Assistants.settleAnnouncements")(function* (
    row: AssistantRow,
  ) {
    const pending = [...pendingAnnouncements.entries()].filter(
      ([, announcement]) => announcement.assistantId === row.id,
    );
    if (pending.length === 0 || row.thread_id === null) {
      return { identity: row.announced_identity, memory: row.announced_memory };
    }
    const { runs } = yield* projections
      .getThreadRecords(ThreadId.make(row.thread_id), ["runs"], {
        runIds: pending.map(([runId]) => RunId.make(runId)),
      })
      .pipe(Effect.mapError(failed("The conversation's runs could not be read")));
    let told = { identity: row.announced_identity, memory: row.announced_memory };
    for (const run of runs.toSorted((left, right) => left.ordinal - right.ordinal)) {
      const announcement = pendingAnnouncements.get(run.id);
      if (announcement === undefined) continue;
      if (ACCEPTED_RUN.has(run.status)) told = announcement.keys;
      if (ACCEPTED_RUN.has(run.status) || REFUSED_RUN.has(run.status)) {
        pendingAnnouncements.delete(run.id);
      }
    }
    if (told.identity !== row.announced_identity || told.memory !== row.announced_memory) {
      yield* markAnnounced(row.id, told);
    }
    return told;
  });

  // A record that waited for a busy conversation, or for a server that just appeared in settings.
  const applyFor = (threadId: string | undefined) =>
    rows.pipe(
      Effect.flatMap((all) =>
        Effect.forEach(
          all.filter(
            (row) =>
              threadId === undefined ||
              row.thread_id === threadId ||
              assistantOfThread(threadId) === row.id,
          ),
          (row) => applyReach(row.id),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("An assistant's reach was not applied", cause),
      ),
    );

  // The person's ask to start fresh. Taking it back reaches only an ask no message has claimed: a
  // message already sent fresh stays fresh, since the base has no way to change a queued message.
  const setFreshStart = Effect.fn("Assistants.setFreshStart")(function* (
    id: string,
    armed: boolean,
  ) {
    const row = yield* requireRow(id);
    const armedAt = armed ? (row.fresh_start_armed_at ?? (yield* now)) : null;
    yield* sql`UPDATE assistants SET fresh_start_armed_at = ${armedAt} WHERE id = ${id}`.pipe(
      Effect.mapError(dbFailed),
    );
    return yield* get(id);
  });

  const listResets = Effect.fn("Assistants.listResets")(function* (id: string) {
    const row = yield* requireRow(id);
    const found = yield* sql<{
      readonly message_id: string;
      readonly run_id: string;
      readonly reason: FreshStartReason;
      readonly started_at: string;
      readonly idle_since: string | null;
    }>`
      SELECT message_id, run_id, reason, started_at, idle_since FROM assistant_resets
      WHERE assistant_id = ${row.id} AND thread_id = ${row.thread_id} AND run_id IS NOT NULL
      ORDER BY started_at, message_id
    `.pipe(Effect.mapError(dbFailed));
    return found.map((reset): AssistantReset => ({
      messageId: reset.message_id,
      runId: reset.run_id,
      reason: reset.reason,
      at: reset.started_at,
      idleSince: reset.idle_since,
    }));
  });

  /**
   * Claims a fresh start in one transaction: a quiet interval is claimed once, and the ask moves onto
   * the claim. The composer's own fresh start is recorded whatever was claimed (the base starts it
   * fresh anyway); nothing is claimed while the base would refuse one (`refused`).
   */
  const claimFreshStart = (
    row: AssistantRow,
    message: AssistantMessage,
    thread: Parameters<typeof freshStartFor>[0]["thread"],
    refused: boolean,
  ) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [state] = yield* sql<{ readonly fresh_start_armed_at: string | null }>`
          SELECT fresh_start_armed_at FROM assistants WHERE id = ${row.id}
        `;
        const armedAt = state?.fresh_start_armed_at ?? null;
        const quiet = thread === null ? null : idleSince(thread);
        const quietIso = quiet === null ? null : DateTime.formatIso(quiet);
        const quietTaken =
          quietIso !== null &&
          (yield* sql`
            SELECT 1 FROM assistant_resets
            WHERE assistant_id = ${row.id} AND idle_since = ${quietIso}
          `).length > 0;
        const fresh = freshStartFor({
          message,
          thread,
          idleResetMinutes: row.idle_reset_minutes,
          armed: armedAt !== null,
          now: yield* DateTime.now,
        });
        const composer = message.freshContext === true;
        if (refused || fresh === null || (quietTaken && !composer)) return false;
        const usesAsk = fresh.reason === "asked" && armedAt !== null;
        if (usesAsk) {
          yield* sql`UPDATE assistants SET fresh_start_armed_at = NULL WHERE id = ${row.id}`;
        }
        yield* sql`
          INSERT INTO assistant_resets
            (message_id, assistant_id, thread_id, reason, idle_since, armed_at, sent_at)
          VALUES (
            ${message.messageId}, ${row.id}, ${message.threadId}, ${fresh.reason},
            ${quietTaken ? null : quietIso}, ${usesAsk ? armedAt : null}, ${yield* now}
          )
        `;
        return true;
      }),
    );

  /**
   * As the base takes in a person's message to an assistant's conversation: whether its turn starts
   * a fresh session (AssistantFreshStart.ts), claimed when it does. A message the base already holds
   * keeps what it got: fresh exactly when it has a claim. Never fails: a message is never held up.
   */
  const freshIntake = Effect.fn("Assistants.freshIntake")(
    function* (message: AssistantMessage) {
      if (message.createdBy !== "user" || message.scheduledTaskId !== undefined) return false;
      const registered = assistantForThread(message.threadId);
      const row = registered === undefined ? undefined : yield* findRow(registered.id);
      if (row === undefined || row.thread_id !== message.threadId) return false;
      const claimed = yield* sql`
        SELECT 1 FROM assistant_resets WHERE message_id = ${message.messageId}
      `;
      if (claimed.length > 0) return true;
      const threadId = ThreadId.make(message.threadId);
      const known = yield* projections.getMessagesById(threadId, [
        MessageId.make(message.messageId),
      ]);
      if (known.size > 0) return false;
      yield* healClaims(row.id);
      const { contextTransfers } = yield* projections.getThreadRecords(
        threadId,
        ["contextTransfers"],
        { contextTransferStatuses: ["pending"] },
      );
      // The base refuses a fresh start while a fork's or merge-back's context is still to apply.
      const refused = contextTransfers.some(
        (transfer) =>
          transfer.targetThreadId === threadId &&
          transfer.status === "pending" &&
          (transfer.type === "fork" || transfer.type === "merge_back"),
      );
      const thread = yield* projections.getThreadShell(threadId);
      return yield* claimFreshStart(row, message, thread, refused);
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A message to an assistant was sent without a fresh-start check", {
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  /** Takes back a claim whose run never started: its row goes and its ask, if it used one, returns. */
  const unclaim = (messageId: string) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const [claim] = yield* sql<{
          readonly assistant_id: string;
          readonly armed_at: string | null;
        }>`
          SELECT assistant_id, armed_at FROM assistant_resets
          WHERE message_id = ${messageId} AND run_id IS NULL
        `;
        if (claim === undefined) return;
        if (claim.armed_at !== null) {
          yield* sql`
            UPDATE assistants SET fresh_start_armed_at = COALESCE(fresh_start_armed_at, ${claim.armed_at})
            WHERE id = ${claim.assistant_id}
          `;
        }
        yield* sql`DELETE FROM assistant_resets WHERE message_id = ${messageId}`;
      }),
    );

  /**
   * A claimed fresh start's run moved on: once it has started (the agent has the prompt: it has a
   * start time) the claim is a reset point, the newest 200 an assistant has kept; a run that ended
   * without starting, such as one stopped first, gives the claim back. A fresh run without a claim
   * (a schedule bound to the conversation) is left alone.
   */
  const settleFreshRun = Effect.fn("Assistants.settleFreshRun")(function* (
    run: Pick<OrchestrationV2Run, "id" | "status" | "userMessageId" | "startedAt">,
  ) {
    if (run.startedAt === null || NOT_STARTED_RUN.has(run.status)) {
      return TERMINAL_RUN.has(run.status) ? yield* unclaim(run.userMessageId) : undefined;
    }
    const startedAt = DateTime.formatIso(run.startedAt);
    const [confirmed] = yield* sql<{ readonly assistant_id: string }>`
      UPDATE assistant_resets SET run_id = ${run.id}, started_at = ${startedAt}
      WHERE message_id = ${run.userMessageId} AND run_id IS NULL
      RETURNING assistant_id
    `;
    if (confirmed === undefined) return;
    yield* sql`
      DELETE FROM assistant_resets
      WHERE assistant_id = ${confirmed.assistant_id} AND run_id IS NOT NULL AND message_id NOT IN (
        SELECT message_id FROM assistant_resets
        WHERE assistant_id = ${confirmed.assistant_id} AND run_id IS NOT NULL
        ORDER BY started_at DESC, message_id DESC
        LIMIT ${RESETS_KEPT}
      )
    `;
  });

  /**
   * Settles an assistant's claims whose message or run moved on unseen: one whose message the base
   * doesn't hold (a send it refused, a client gone before it was taken) is given back, and one whose
   * run started or ended is settled. Run before each decision and at start; one still waiting for its
   * run stays. Every assistant's when `assistantId` is left out.
   */
  const healClaims = Effect.fn("Assistants.healClaims")(function* (assistantId?: string) {
    const open = yield* sql<{ readonly message_id: string; readonly thread_id: string }>`
      SELECT message_id, thread_id FROM assistant_resets
      WHERE run_id IS NULL AND (${assistantId ?? null} IS NULL OR assistant_id = ${assistantId ?? null})
    `;
    for (const claim of open) {
      const threadId = ThreadId.make(claim.thread_id);
      const known = yield* projections.getMessagesById(threadId, [
        MessageId.make(claim.message_id),
      ]);
      if (known.size === 0) {
        yield* unclaim(claim.message_id);
        continue;
      }
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
        latestRunLimit: 20,
      });
      const run = runs.find((candidate) => candidate.userMessageId === claim.message_id);
      if (run !== undefined) yield* settleFreshRun(run);
    }
  });

  /**
   * Before a prompt goes to an assistant's conversation: its context is read again (the agent
   * builds its instructions from it next), and the prompt opens with the header. An agent that keeps
   * the instructions it started with also gets one line per file that changed since it was last
   * told, once; any other agent resends the changed instructions itself.
   */
  const headedPrompt = Effect.fn("Assistants.headedPrompt")(
    function* (prompt: AssistantPrompt) {
      // Its conversation or one of its run threads.
      const registered = assistantForThread(prompt.threadId);
      const row = registered === undefined ? undefined : yield* findRow(registered.id);
      if (row === undefined) return prompt.text;
      const saves = yield* savesKnowledge(prompt.threadId);
      const read = Option.map(yield* refreshContext(row), ({ keys }) => toldKeys(keys, saves));
      const conversation = runThreadFor(prompt.threadId) === undefined;
      // A claimed fresh start says why in the header; the claim settles once the run reaches the agent.
      const [claim] =
        prompt.fresh && conversation && prompt.messageId !== undefined
          ? yield* sql<{ readonly reason: FreshStartReason; readonly idle_since: string | null }>`
              SELECT reason, idle_since FROM assistant_resets WHERE message_id = ${prompt.messageId}
            `
          : [];
      const fresh =
        claim === undefined ? undefined : { reason: claim.reason, idleSince: claim.idle_since };
      if (prompt.text.trim() === "" || prompt.text.trimStart().startsWith("/")) return prompt.text;
      // Only agents that keep the instructions they started with are told, and only they consume
      // the change: it counts as told once the agent accepted this run's prompt (the run follower).
      // Each scheduled run, and a fresh start, begins a session built from the files as they are.
      const pinned = PINNED_INSTRUCTIONS.has(prompt.driver) && conversation;
      const told = pinned ? yield* settleAnnouncements(row) : undefined;
      const changed = Option.match(read, {
        onNone: () => [],
        onSome: (keys) =>
          told === undefined || prompt.fresh
            ? []
            : [
                ...(keys.identity === told.identity ? [] : [IDENTITY_FILE]),
                ...(memoryFileMoved(told.memory, keys.memory) ? [MEMORY_FILE] : []),
              ],
      });
      // The rule for its memory is in those instructions too, so a change of it is told the same way.
      const memoryFor =
        Option.isSome(read) &&
        told !== undefined &&
        !prompt.fresh &&
        memoryPurposeMoved(told.memory, read.value.memory)
          ? { savesKnowledge: saves }
          : undefined;
      if (
        Option.isSome(read) &&
        pinned &&
        (changed.length > 0 || memoryFor !== undefined || prompt.fresh)
      ) {
        pendingAnnouncements.set(prompt.runId, { assistantId: row.id, keys: read.value });
      }
      const trigger = triggerOf(prompt.message);
      const header = renderTurnHeader({
        now: wallClock(),
        timeZone: localTimeZone(),
        trigger:
          trigger?.kind === "person"
            ? { kind: "person", name: readPatchyConnection()?.person.name ?? null }
            : trigger,
        changed: changed.map((file) => ({ file, path: path.join(folderOf(row.id), file) })),
        ...(fresh === undefined ? {} : { fresh }),
        ...(memoryFor === undefined ? {} : { memoryFor }),
        looksUpKnowledge: knowledgeOn() && reachesPatchy(routeForThread(prompt.threadId)),
      });
      return `${header}\n\n${prompt.text}`;
    },
    (effect, prompt) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("An assistant's prompt went without its header", cause).pipe(
            Effect.as(prompt.text),
          ),
        ),
      ),
  );

  yield* publish;
  Patchy.setAssistantSource(contextForThread);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Patchy.setAssistantSource(undefined);
      setPromptHook(undefined);
      setIntakeHook(undefined);
      setMentionHook(undefined);
      clearAssistants();
    }),
  );
  setPromptHook(headedPrompt);
  setIntakeHook(freshIntake);
  // An @ mention tells a conversation an assistant's name and job, read from its instructions.
  setMentionHook((assistantId) =>
    Effect.gen(function* () {
      const row = yield* findRow(assistantId);
      if (row === undefined) return mentionText(null);
      const identity = yield* readFile(assistantId, IDENTITY_FILE).pipe(
        Effect.map((file) => file.content),
        Effect.orElseSucceed(() => ""),
      );
      return mentionText({ name: row.name, isDefault: row.is_default === 1, job: jobOf(identity) });
    }).pipe(Effect.orElseSucceed(() => mentionText(null))),
  );
  // A family thread whose session resolved on the other side of everything from its stored switch.
  const outOfStep = yield* Queue.unbounded<string>();
  setOutOfStepHook((assistantId) => Queue.offerUnsafe(outOfStep, assistantId));
  yield* Effect.addFinalizer(() => Effect.sync(() => setOutOfStepHook(undefined)));
  // What a thread's sessions get now, an assistant's record included, for its sign-in cards.
  setThreadServersLookup((threadId) =>
    Effect.gen(function* () {
      const thread = yield* projections.getThread(ThreadId.make(threadId));
      return serversNow(yield* settingsService.getSettings, {
        ...thread,
        providerInstanceId: thread.modelSelection.instanceId,
      });
    }).pipe(Effect.orElseSucceed(() => undefined)),
  );
  yield* Effect.addFinalizer(() => Effect.sync(() => setThreadServersLookup(undefined)));
  // Before the server takes commands, so the first conversation of a home already starts in Auto.
  yield* setRecentWindowOnce().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Recent's window was not set", cause)),
  );
  yield* setAutoModeOnce().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Auto was not made the default", cause)),
  );
  yield* setThreadGroupsOnce().pipe(
    Effect.catchCause((cause) => Effect.logWarning("Thread groups were not turned on", cause)),
  );
  // After the orchestration activates: the repair and the appliers dispatch to it. A run that
  // settles, or a settings change, applies records that waited.
  const started = yield* Deferred.make<void>();
  yield* forkParked(
    Effect.gen(function* () {
      yield* repair;
      yield* healClaims().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Open fresh starts were not settled", cause),
        ),
      );
      const follow = <A, E>(
        changes: Stream.Stream<A, E>,
        apply: (change: A) => Effect.Effect<void>,
      ) =>
        Effect.forkScoped(
          Stream.runForEach(changes, apply).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Assistants stopped following changes", cause),
            ),
          ),
          { startImmediately: true },
        );
      yield* follow(orchestrator.streamDomainEvents, (event) => {
        if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
        const freshClaim =
          event.payload.freshContext === true &&
          assistantForThread(event.threadId) !== undefined &&
          runThreadFor(event.threadId) === undefined
            ? settleFreshRun(event.payload).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("A fresh start's run was not settled", cause),
                ),
              )
            : Effect.void;
        return event.type === "run.updated" && TERMINAL_RUN.has(event.payload.status)
          ? Effect.andThen(freshClaim, applyFor(event.threadId))
          : freshClaim;
      });
      yield* follow(settingsService.streamChanges, () => applyFor(undefined));
      yield* follow(Stream.fromQueue(outOfStep), (assistantId) =>
        applyReach(assistantId).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("An assistant's reach was not applied", cause),
          ),
        ),
      );
      yield* Deferred.succeed(started, undefined);
    }),
  );

  // One command: the base's detach for a tools change, with the switches as they are, refused while
  // the thread has unfinished work.
  const followConnectionOf = (threadId: string) =>
    PatchyFollow.followConnection({
      threadId,
      // Whether its next session would reach Patchy, read as a session's tools are, recording nothing.
      gainsAccess: Effect.gen(function* () {
        const thread = yield* projections.getThread(ThreadId.make(threadId));
        const route = routeNow(yield* settingsService.getSettings, {
          ...thread,
          providerInstanceId: thread.modelSelection.instanceId,
        });
        return reachesPatchy(route);
      }),
      detach: Effect.gen(function* () {
        const thread = yield* projections.getThread(ThreadId.make(threadId));
        const nonce = yield* random.uuidV4();
        yield* orchestrator.dispatch({
          type: "thread.tool-overrides.set",
          commandId: CommandId.make(`patchy-follow:${threadId}:${nonce}`),
          threadId: ThreadId.make(threadId),
          toolOverrides: thread.toolOverrides ?? {},
          detach: true,
        });
      }),
    });

  // Profile writes from a second controller don't necessarily change a thread. Wake other
  // clients through the same host-local subscription as schedule and proposal changes.
  const announce = withSchedules((service) => service.announce);
  const announcing =
    <I, A, E>(write: (input: I) => Effect.Effect<A, E>) =>
    (input: I) =>
      Effect.tap(write(input), () => announce);

  return Assistants.of({
    followConnection: followConnectionOf,
    list: Effect.flatMap(rows, (all) => Effect.forEach(all, present)),
    get,
    create: announcing(create),
    proposalFacts,
    launchFor,
    createProposed,
    update: announcing(update),
    readPicture,
    archive: announcing(archive),
    restore: announcing(restore),
    remove: announcing(remove),
    readFile,
    writeFile: announcing(writeFile),
    listSkills,
    getReach,
    setReach: announcing(setReach),
    startFresh: Effect.fn("Assistants.startFresh")((id: string) =>
      Effect.tap(setFreshStart(id, true), () => announce),
    ),
    cancelFreshStart: Effect.fn("Assistants.cancelFreshStart")((id: string) =>
      Effect.tap(setFreshStart(id, false), () => announce),
    ),
    listResets,
    repair,
    started: Deferred.await(started),
  });
});

/** The server's assistants and their schedules, with the base projections they read. */
export const layer = Layer.effect(Assistants, make).pipe(
  // Proposals announce through the schedules.
  Layer.provideMerge(AssistantProposals.layer),
  Layer.provideMerge(ConnectionGrants.layer),
  Layer.provideMerge(AssistantSchedules.layer),
  // The apps door's apps and live routes ride along, so the app's own MCP server has them with no
  // server line, and so does the Patchy account they and the local `patchy` endpoint call through.
  Layer.provideMerge(Layer.merge(PatchyAccount.layerApps, PatchyAppsTools.layerDoorRoutes)),
  Layer.provideMerge(PatchyAccount.layer),
  Layer.provide(Layer.merge(ProjectionStore.layer, IdAllocator.layer)),
);
