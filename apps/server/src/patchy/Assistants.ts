// Patchy prototype: assistants. Each is a row in `assistants.sqlite`, a folder of plain files keyed by
// its id (`<home>/assistants/<id>/`), and one conversation: a base thread in a base project rooted at
// that folder, made through the base's services. What it reaches is the app's own record, enforced
// where sessions resolve their tools (AssistantRegistry.ts) and mirrored onto the thread's overrides.
import {
  type AgentToolsList,
  type Assistant,
  type AssistantFile,
  type AssistantFileName,
  type AssistantReach,
  type AssistantSkill,
  CommandId,
  type CreateAssistantInput,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ModelSelection,
  type OrchestrationV2AppThread,
  PatchyAssistantError,
  ProjectId,
  ProviderInstanceId,
  type SetAssistantReachInput,
  ThreadId,
  type ThreadToolOverrides,
  type UpdateAssistantInput,
} from "@patchy-desktop/contracts";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { resolveProjectSettings } from "@patchy-desktop/shared/projectSettings";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type AssistantContextRead,
  assistantFile,
  assistantFolder,
  IDENTITY_FILE,
  localTimeZone,
  MEMORY_FILE,
  readAssistantContext,
  readAssistantSkills,
  renderTurnHeader,
  SKILL_FILE,
  SKILLS_DIR,
  triggerOf,
  wallClock,
} from "./AssistantContext.ts";
import {
  type AssistantPrompt,
  type AssistantScope,
  contextForThread,
  overridesForReach,
  setAssistants,
  setPromptHook,
} from "./AssistantRegistry.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { listAgentTools } from "./PatchyAgentTools.ts";
import { readPatchyConnection } from "./PatchyConnection.ts";

export const ASSISTANTS_DIR = "assistants";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What the editor may read or write; the files the agent keeps are far smaller. */
const EDITABLE_MAX_BYTES = 256 * 1024;
/**
 * Agents whose sessions keep the standing instructions they started with (Claude Code pins a
 * session's system prompt); the others resend changed instructions themselves. Pi gets none yet.
 */
const PINNED_INSTRUCTIONS = new Set(["claudeAgent"]);

interface AssistantRow {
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
}

const notFound = (id: string) =>
  new PatchyAssistantError({ reason: "not_found", message: `No assistant has the id ${id}.` });

const describe = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : String(cause);

const failed = (what: string) => (cause: unknown) =>
  new PatchyAssistantError({ reason: "failed", message: `${what}: ${describe(cause)}` });

const TERMINAL_RUN = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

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
    /** The first assistant made is the default. */
    readonly create: (
      input: CreateAssistantInput,
    ) => Effect.Effect<Assistant, PatchyAssistantError>;
    readonly update: (
      input: UpdateAssistantInput,
    ) => Effect.Effect<Assistant, PatchyAssistantError>;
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
    /**
     * The start-up repair. It only creates: a row's missing folder, files, project or conversation,
     * a conversation the base archived behind the record's back restored, and one default when none
     * is marked. A folder without a row is left where it is. Safe to run again.
     */
    readonly repair: Effect.Effect<void>;
    /** Done once the start-up repair has run and settled runs and settings changes are followed. */
    readonly started: Effect.Effect<void>;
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

  // Creating (and its clean-up), deleting and marking the default never interleave.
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

  /** Tells the synchronous seams the current assistants, records and contexts. */
  const publish = Effect.gen(function* () {
    const all = yield* rows;
    const registered = yield* Effect.forEach(all, (row) =>
      row.thread_id === null
        ? Effect.succeed([])
        : Effect.map(scopesOf(row.id), (scopes) => [
            {
              id: row.id,
              isDefault: row.is_default === 1,
              threadId: row.thread_id!,
              scopes,
              context: contexts.get(row.id)?.text ?? "",
            },
          ]),
    );
    setAssistants(registered.flat());
  });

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
  });

  const now = Effect.map(DateTime.now, DateTime.formatIso);
  const settings = settingsService.getSettings.pipe(
    Effect.mapError(failed("Patchy's settings could not be read")),
  );
  const commandId = (row: AssistantRow, what: string) =>
    Effect.map(random.uuidV4(), (nonce) =>
      CommandId.make(`patchy-assistant:${row.id}:${what}:${nonce}`),
    );

  const ensureFolder = Effect.fn("Assistants.ensureFolder")(function* (id: string) {
    const folder = folderOf(id);
    yield* fs.makeDirectory(path.join(folder, SKILLS_DIR), { recursive: true });
    for (const file of [IDENTITY_FILE, MEMORY_FILE]) {
      const target = yield* withFiles(assistantFile(root, id, file));
      if (!(yield* fs.exists(target))) yield* fs.writeFileString(target, "");
    }
  });

  const hashOf = (content: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(content))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  /** A whole file for the editor: a plain file inside the folder, at most EDITABLE_MAX_BYTES. */
  const readEditable = (target: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (!(yield* fs.exists(target))) return "";
        const handle = yield* fs.open(target, { flag: "r", noFollow: true });
        const size = Number((yield* handle.stat).size);
        if (size > EDITABLE_MAX_BYTES) {
          return yield* new PatchyAssistantError({
            reason: "failed",
            message: `${path.basename(target)} is larger than ${EDITABLE_MAX_BYTES / 1024} KB, too large to edit here.`,
          });
        }
        const bytes = yield* handle.readAlloc(size);
        return new TextDecoder().decode(Option.getOrElse(bytes, () => new Uint8Array()));
      }),
    );

  const knownTools = Effect.fn("Assistants.knownTools")(function* (
    row: AssistantRow,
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

  const modelSelectionFor = Effect.fn("Assistants.modelSelectionFor")(function* (
    projectId: ProjectId,
    requested: ModelSelection | undefined,
  ) {
    const resolved = resolveProjectSettings(yield* settings, projectId).settings;
    return {
      modelSelection:
        requested ??
        resolved.defaultModelSelection ??
        ({ instanceId: ProviderInstanceId.make("codex"), model: DEFAULT_MODEL } as const),
      runtimeMode: resolved.defaultRuntimeMode,
    };
  });

  /**
   * Makes whatever of an assistant's project and conversation is gone, through the base's own
   * services, and records them on its row: a project deleted through the base is made again, one
   * archived through the base is restored, a deleted thread is replaced. Idempotent: the launch's
   * command id is fixed per thread it replaces, so a retry after a crash finds the thread it made.
   */
  const ensureConversation = Effect.fn("Assistants.ensureConversation")(function* (
    row: AssistantRow,
    requested?: ModelSelection,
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
      current = { ...current, project_id: made.id };
    } else if (project.value.archivedAt != null) {
      yield* projects
        .update({
          commandId: yield* commandId(row, "restore-project"),
          projectId: project.value.id,
          archived: false,
        })
        .pipe(Effect.mapError(failed("The assistant's folder could not be restored")));
    }
    if ((yield* findThread(current.thread_id)) !== null) return current;
    const projectId = ProjectId.make(current.project_id!);
    const { modelSelection, runtimeMode } = yield* modelSelectionFor(projectId, requested);
    const launched = yield* threadLaunch
      .launch({
        commandId: CommandId.make(
          `patchy-assistant:${row.id}:thread:${current.thread_id ?? "first"}`,
        ),
        projectId,
        title: row.name,
        titleRenamed: true,
        modelSelection,
        runtimeMode,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        toolOverrides: yield* desiredOverrides(current, null),
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("The assistant's conversation could not be made")));
    yield* sql`UPDATE assistants SET thread_id = ${launched.threadId} WHERE id = ${row.id}`.pipe(
      Effect.mapError(dbFailed),
    );
    return { ...current, thread_id: launched.threadId };
  });

  /**
   * Mirrors an assistant's record onto its conversation's overrides, merging only the switches the
   * record owns. The record is enforced at tool resolution either way; the mirror detaches an idle
   * session so a change takes effect, and is what the base's own listing and workers see. A busy
   * thread refuses it: the next settled run, settings change or start-up tries again. One applier
   * per assistant, reading the latest record and overrides inside it, so an older write never lands
   * last. A base override edit between its read and its write can still be replaced; the record
   * still holds at resolution.
   */
  const applyReach = Effect.fn("Assistants.applyReach")(function* (id: string) {
    const applier = yield* applierOf(id);
    return yield* applier.withPermits(1)(
      Effect.gen(function* () {
        const row = yield* findRow(id);
        if (row === undefined || row.archived_at !== null) return false;
        const thread = yield* findThread(row.thread_id);
        if (thread === null) return false;
        const desired = yield* desiredOverrides(row, thread);
        if (sameOverrides(thread.toolOverrides, desired)) return true;
        return yield* orchestrator
          .dispatch({
            type: "thread.tool-overrides.set",
            commandId: yield* commandId(row, "reach"),
            threadId: thread.id,
            toolOverrides: desired,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logInfo("An assistant's reach waits for its conversation to settle", {
                assistantId: id,
                cause: describe(cause),
              }).pipe(Effect.as(false)),
            ),
          );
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

  /** Brings one assistant back in step with its row; creates only, never moves or deletes. */
  const repairOne = Effect.fn("Assistants.repairOne")(function* (row: AssistantRow) {
    yield* ensureFolder(row.id);
    const repaired = yield* ensureConversation(row);
    yield* setThreadArchived(repaired, repaired.archived_at !== null);
    yield* publish;
    yield* refreshContext(repaired);
    if (repaired.archived_at === null) yield* applyReach(repaired.id);
  });

  /** A repair started from a read that found the conversation gone, at most one per assistant. */
  const repairInBackground = (row: AssistantRow) =>
    repairing.has(row.id)
      ? Effect.void
      : Effect.sync(() => repairing.add(row.id)).pipe(
          Effect.andThen(
            FiberSet.run(backgroundRepairs)(
              repairOne(row).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("An assistant could not be repaired", {
                    assistantId: row.id,
                    cause,
                  }),
                ),
                Effect.ensuring(Effect.sync(() => repairing.delete(row.id))),
              ),
            ),
          ),
          Effect.asVoid,
        );

  /** The assistant as a client sees it; a conversation gone, or out of step, starts a repair. */
  const present = Effect.fn("Assistants.present")(function* (row: AssistantRow) {
    const thread = yield* findThread(row.thread_id);
    if (thread === null || (thread.archivedAt !== null) !== (row.archived_at !== null)) {
      yield* repairInBackground(row);
    }
    return toAssistant(row, thread !== null);
  });

  const get = (id: string) => Effect.flatMap(requireRow(id), present);

  const create = Effect.fn("Assistants.create")(function* (input: CreateAssistantInput) {
    const id = yield* random.uuidV4();
    const createdAt = yield* now;
    // The whole creation holds the lock, so a failed first one can't leave the next without a default.
    const made = yield* lifecycleStep(
      Effect.gen(function* () {
        const hasDefault = (yield* rows).some((existing) => existing.is_default === 1);
        const row: AssistantRow = {
          id,
          name: input.name,
          avatar: input.avatar ?? null,
          is_default: hasDefault ? 0 : 1,
          project_id: null,
          thread_id: null,
          created_at: createdAt,
          archived_at: null,
          announced_identity: "",
          announced_memory: "",
        };
        // The servers known now stay as settings have them; one that appears later is the
        // record's to decide (overridesForReach).
        const known = yield* knownTools(row, null);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO assistants (id, name, avatar, is_default, created_at)
                VALUES (${row.id}, ${row.name}, ${row.avatar}, ${row.is_default}, ${row.created_at})
              `;
              for (const server of known.mcpServers) {
                yield* sql`
                  INSERT INTO assistant_scopes (assistant_id, kind, name, enabled)
                  VALUES (${row.id}, 'mcp', ${server.name}, ${server.settingsEnabled ? 1 : 0})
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
          return yield* ensureConversation(row, input.modelSelection);
        }).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              yield* sql`DELETE FROM assistants WHERE id = ${id}`.pipe(Effect.ignore);
              yield* removeFolder(id).pipe(Effect.ignore);
            }),
          ),
        );
      }),
    );
    yield* publish;
    // Its conversation starts out told about the files as they are now.
    const read = yield* refreshContext(made);
    if (Option.isSome(read)) yield* markAnnounced(made.id, read.value.keys);
    return toAssistant(made);
  });

  const markAnnounced = (id: string, keys: AssistantContextRead["keys"]) =>
    sql`
      UPDATE assistants SET announced_identity = ${keys.identity}, announced_memory = ${keys.memory}
      WHERE id = ${id}
    `.pipe(Effect.mapError(dbFailed));

  const update = Effect.fn("Assistants.update")(function* (input: UpdateAssistantInput) {
    const row = yield* requireRow(input.id);
    const name = input.name ?? row.name;
    const avatar = input.avatar === undefined ? row.avatar : input.avatar;
    yield* sql`UPDATE assistants SET name = ${name}, avatar = ${avatar} WHERE id = ${row.id}`.pipe(
      Effect.mapError(dbFailed),
    );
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

  const archive = Effect.fn("Assistants.archive")(function* (id: string) {
    const row = yield* requireRow(id);
    yield* refuseDefault(row, "archived");
    if (row.archived_at !== null) return toAssistant(row);
    yield* setThreadArchived(row, true);
    const archivedAt = yield* now;
    yield* sql`UPDATE assistants SET archived_at = ${archivedAt} WHERE id = ${id}`.pipe(
      Effect.mapError(dbFailed),
    );
    return toAssistant({ ...row, archived_at: archivedAt });
  });

  const restore = Effect.fn("Assistants.restore")(function* (id: string) {
    const row = yield* requireRow(id);
    if (row.archived_at === null) return toAssistant(row);
    yield* setThreadArchived(row, false);
    yield* sql`UPDATE assistants SET archived_at = NULL WHERE id = ${id}`.pipe(
      Effect.mapError(dbFailed),
    );
    yield* applyReach(id);
    return toAssistant({ ...row, archived_at: null });
  });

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

  const remove = Effect.fn("Assistants.remove")(function* (id: string) {
    const row = yield* requireRow(id);
    yield* refuseDefault(row, "deleted");
    yield* setThreadArchived(row, true);
    // Rows first: a crash before the folder goes leaves a folder without a row, which the repair
    // leaves alone rather than reviving the assistant.
    yield* lifecycleStep(
      sql`DELETE FROM assistants WHERE id = ${id}`.pipe(Effect.mapError(dbFailed)),
    );
    contexts.delete(id);
    yield* publish;
    yield* removeFolder(id).pipe(
      Effect.mapError(failed("The assistant's folder could not be removed")),
    );
  });

  const editableFile = (id: string, file: AssistantFileName) =>
    withFiles(assistantFile(root, id, file)).pipe(
      Effect.mapError(
        (cause) => new PatchyAssistantError({ reason: "failed", message: cause.message }),
      ),
    );

  const readFile = Effect.fn("Assistants.readFile")(function* (
    id: string,
    file: AssistantFileName,
  ) {
    yield* requireRow(id);
    const content = yield* readEditable(yield* editableFile(id, file)).pipe(
      Effect.catchTag("PlatformError", failed(`${file} could not be read`)),
    );
    return { content, hash: yield* hashOf(content) };
  });

  const writeFile: Assistants["Service"]["writeFile"] = Effect.fn("Assistants.writeFile")(
    function* (input) {
      yield* requireRow(input.id);
      const target = yield* editableFile(input.id, input.file);
      const staleUnless = Effect.gen(function* () {
        const currentHash = yield* hashOf(yield* readEditable(target));
        if (currentHash !== input.expectedHash) {
          return yield* new PatchyAssistantError({
            reason: "stale_file",
            message: `${input.file} changed since it was read, perhaps by the assistant itself. Read it again before saving.`,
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
        }).pipe(Effect.catchTag("PlatformError", failed(`${input.file} could not be saved`))),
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
    const scope = (kind: AssistantScope["kind"], name: string) =>
      scopes.find((entry) => entry.kind === kind && entry.name === name);
    const desired = overridesForReach({
      current: thread?.toolOverrides,
      scopes,
      knownServers: tools.mcpServers.map((server) => server.name),
      isDefault: row.is_default === 1,
    });
    return {
      mcpServers: tools.mcpServers.map((server) => {
        const own = scope("mcp", server.name);
        return {
          name: server.name,
          summary: server.summary,
          definedBy: server.definedBy,
          enabled: own !== undefined ? own.enabled : row.is_default === 1 && server.settingsEnabled,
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
      applied: thread !== null && sameOverrides(thread.toolOverrides, desired),
    } satisfies AssistantReach;
  });

  const getReach = Effect.fn("Assistants.getReach")(function* (id: string) {
    return yield* reachOf(yield* requireRow(id));
  });

  const setReach = Effect.fn("Assistants.setReach")(function* (input: SetAssistantReachInput) {
    const row = yield* requireRow(input.id);
    const changes = [
      ...Object.entries(input.mcpServers ?? {}).map(([name, on]) => ["mcp", name, on] as const),
      ...Object.entries(input.skills ?? {}).map(([name, on]) => ["skill", name, on] as const),
    ];
    yield* sql
      .withTransaction(
        Effect.forEach(
          changes,
          ([kind, name, on]) => sql`
            INSERT INTO assistant_scopes (assistant_id, kind, name, enabled)
            VALUES (${row.id}, ${kind}, ${name}, ${on ? 1 : 0})
            ON CONFLICT (assistant_id, kind, name) DO UPDATE SET enabled = excluded.enabled
          `,
          { discard: true },
        ),
      )
      .pipe(Effect.mapError(dbFailed));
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
    yield* Effect.forEach(
      all,
      (row) =>
        repairOne(row).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("An assistant could not be repaired", { assistantId: row.id, cause }),
          ),
        ),
      { discard: true },
    );
    yield* publish;
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Assistants were not repaired", cause)),
    Effect.withSpan("Assistants.repair"),
  );

  // A record that waited for a busy conversation, or for a server that just appeared in settings.
  const applyFor = (threadId: string | undefined) =>
    rows.pipe(
      Effect.flatMap((all) =>
        Effect.forEach(
          all.filter((row) => threadId === undefined || row.thread_id === threadId),
          (row) => applyReach(row.id),
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("An assistant's reach was not applied", cause),
      ),
    );

  /**
   * Before a prompt goes to an assistant's conversation: its context is read again (the agent
   * builds its instructions from it next), and the prompt opens with the header. An agent that keeps
   * the instructions it started with also gets one line per file that changed since it was last
   * told, once; any other agent resends the changed instructions itself.
   */
  const headedPrompt = (prompt: AssistantPrompt) =>
    Effect.gen(function* () {
      const row = (yield* sql<AssistantRow>`
        SELECT * FROM assistants WHERE thread_id = ${prompt.threadId}
      `.pipe(Effect.mapError(dbFailed)))[0];
      if (row === undefined) return prompt.text;
      const read = yield* refreshContext(row);
      if (prompt.text.trim() === "" || prompt.text.trimStart().startsWith("/")) return prompt.text;
      const pinned = PINNED_INSTRUCTIONS.has(prompt.driver);
      const changed = Option.match(read, {
        onNone: () => [],
        onSome: ({ keys }) =>
          !pinned || row.announced_identity === "" || row.announced_memory === ""
            ? []
            : [
                ...(keys.identity === row.announced_identity ? [] : [IDENTITY_FILE]),
                ...(keys.memory === row.announced_memory ? [] : [MEMORY_FILE]),
              ],
      });
      if (Option.isSome(read)) yield* markAnnounced(row.id, read.value.keys);
      const trigger = triggerOf(prompt.message);
      const header = renderTurnHeader({
        now: wallClock(),
        timeZone: localTimeZone(),
        trigger:
          trigger?.kind === "person"
            ? { kind: "person", name: readPatchyConnection()?.person.name ?? null }
            : trigger,
        changed: changed.map((file) => ({ file, path: path.join(folderOf(row.id), file) })),
      });
      return `${header}\n\n${prompt.text}`;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("An assistant's prompt went without its header", cause).pipe(
          Effect.as(prompt.text),
        ),
      ),
      Effect.withSpan("Assistants.headedPrompt"),
    );

  yield* publish;
  Patchy.setAssistantSource(contextForThread);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      Patchy.setAssistantSource(undefined);
      setPromptHook(undefined);
      setAssistants([]);
    }),
  );
  setPromptHook(headedPrompt);
  // After the orchestration activates: the repair and the appliers dispatch to it. A run that
  // settles, or a settings change, applies records that waited.
  const started = yield* Deferred.make<void>();
  yield* forkParked(
    Effect.gen(function* () {
      yield* repair;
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
      yield* follow(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && TERMINAL_RUN.has(event.payload.status)
          ? applyFor(event.threadId)
          : Effect.void,
      );
      yield* follow(settingsService.streamChanges, () => applyFor(undefined));
      yield* Deferred.succeed(started, undefined);
    }),
  );

  return Assistants.of({
    list: Effect.flatMap(rows, (all) => Effect.forEach(all, present)),
    get,
    create,
    update,
    archive,
    restore,
    remove,
    readFile,
    writeFile,
    listSkills,
    getReach,
    setReach,
    repair,
    started: Deferred.await(started),
  });
});

/** The server's assistants, with the base projections they read. */
export const layer = Layer.effect(Assistants, make).pipe(Layer.provide(ProjectionStore.layer));
