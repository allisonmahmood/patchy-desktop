// Patchy prototype: assistants. Each is a row in `assistants.sqlite`, a folder of plain files keyed by
// its id (`<home>/assistants/<id>/`), and one conversation: a base thread in a base project rooted at
// that folder, made through the base's services. What it reaches is the app's own record, applied to
// that thread through the base's per-thread tool overrides. AssistantContext.ts says who it is.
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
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
  assistantInstructionsForFolder,
  IDENTITY_FILE,
  MEMORY_FILE,
  readAssistantSkills,
  SKILL_FILE,
  SKILLS_DIR,
  setAssistantRegistry,
} from "./AssistantContext.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { listAgentTools } from "./PatchyAgentTools.ts";

export const ASSISTANTS_DIR = "assistants";
const ORPHANED_DIR = ".orphaned";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface AssistantRow {
  readonly id: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly is_default: number;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly created_at: string;
  readonly archived_at: string | null;
}

interface ScopeRow {
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly enabled: number;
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

/**
 * The thread overrides that carry an assistant's record: the thread's own, with every server the
 * record governs set as it says. A server without a row is off for an assistant that isn't the
 * default, and follows settings (no override) for the default. Names the record doesn't govern
 * keep whatever the thread has.
 */
export function overridesForReach(input: {
  readonly current: ThreadToolOverrides | undefined;
  readonly scopes: ReadonlyArray<ScopeRow>;
  readonly knownServers: ReadonlyArray<string>;
  readonly isDefault: boolean;
}): ThreadToolOverrides {
  const row = (kind: ScopeRow["kind"], name: string) =>
    input.scopes.find((scope) => scope.kind === kind && scope.name === name);
  const servers = input.knownServers.flatMap((name): Array<[string, boolean]> => {
    const scope = row("mcp", name);
    if (scope !== undefined) return [[name, scope.enabled === 1]];
    return input.isDefault ? [] : [[name, false]];
  });
  const skills = input.scopes
    .filter((scope) => scope.kind === "skill")
    .map((scope): [string, boolean] => [scope.name, scope.enabled === 1]);
  const mcpServers = { ...input.current?.mcpServers, ...Object.fromEntries(servers) };
  const skillSwitches = { ...input.current?.skills, ...Object.fromEntries(skills) };
  return {
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcpServers }),
    ...(Object.keys(skillSwitches).length === 0 ? {} : { skills: skillSwitches }),
  };
}

const sameSwitches = (
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
) => {
  const a = left ?? {};
  const b = right ?? {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => a[key] === b[key]);
};

const sameOverrides = (left: ThreadToolOverrides | undefined, right: ThreadToolOverrides) =>
  sameSwitches(left?.mcpServers, right.mcpServers) && sameSwitches(left?.skills, right.skills);

export class Assistants extends Context.Service<
  Assistants,
  {
    readonly list: Effect.Effect<ReadonlyArray<Assistant>, PatchyAssistantError>;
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
     * The start-up repair: makes a row's missing folder or conversation, moves a folder without a
     * row aside to `.orphaned/` (never deletes it), puts the thread's archive state and the reach
     * record back in step. Safe to run again.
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
  // One change at a time: creating the default, deleting, and writing files never interleave.
  const lock = yield* Semaphore.make(1);
  const serialized = <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermits(1)(effect);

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
    sql<ScopeRow>`SELECT kind, name, enabled FROM assistant_scopes WHERE assistant_id = ${id}`.pipe(
      Effect.mapError(dbFailed),
    );

  // Which folders are assistants', for the sessions' standing context and the turn header.
  const refreshRegistry = Effect.flatMap(rows, (all) =>
    Effect.sync(() => setAssistantRegistry(root, new Map(all.map((row) => [row.id, row.name])))),
  );

  const toAssistant = (row: AssistantRow): Assistant => ({
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    isDefault: row.is_default === 1,
    threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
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
      const target = path.join(folder, file);
      if (!(yield* fs.exists(target))) yield* fs.writeFileString(target, "");
    }
  });

  const hashOf = (content: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(content))
      .pipe(Effect.map(Hex.encode), Effect.orDie);

  const readContent = (file: string) =>
    fs
      .exists(file)
      .pipe(Effect.flatMap((exists) => (exists ? fs.readFileString(file) : Effect.succeed(""))));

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
      providerInstanceId: thread?.providerInstanceId,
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
   * Makes whatever of an assistant's project and conversation is missing, through the base's own
   * services, and records them on its row. Idempotent: a crash anywhere is repaired by running it
   * again (the launch's command id is fixed per attempt, so a retry finds the thread it made).
   */
  const ensureConversation = Effect.fn("Assistants.ensureConversation")(function* (
    row: AssistantRow,
    requested?: ModelSelection,
  ) {
    let current = row;
    if (current.project_id === null) {
      const { project } = yield* projects
        .bootstrap({
          commandId: CommandId.make(`patchy-assistant:${row.id}:project`),
          projectId: ProjectId.make(yield* random.uuidV4()),
          title: row.name,
          workspaceRoot: folderOf(row.id),
        })
        .pipe(Effect.mapError(failed("The assistant's folder could not be registered")));
      yield* sql`UPDATE assistants SET project_id = ${project.id} WHERE id = ${row.id}`.pipe(
        Effect.mapError(dbFailed),
      );
      current = { ...current, project_id: project.id };
    }
    if ((yield* findThread(current.thread_id)) !== null) return current;
    const projectId = ProjectId.make(current.project_id!);
    const { modelSelection, runtimeMode } = yield* modelSelectionFor(projectId, requested);
    const launched = yield* threadLaunch
      .launch({
        // Fixed per conversation it replaces, so a retry after a crash reuses the same thread.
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
   * Puts an assistant's record on its conversation. True once the thread carries it; false while the
   * thread is busy (or missing), which the next settled run, settings change or start-up retries.
   */
  const applyReach = Effect.fn("Assistants.applyReach")(function* (row: AssistantRow) {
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
            assistantId: row.id,
            cause: describe(cause),
          }).pipe(Effect.as(false)),
        ),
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

  const get = (id: string) => Effect.map(requireRow(id), toAssistant);

  const create = Effect.fn("Assistants.create")(function* (input: CreateAssistantInput) {
    const id = yield* random.uuidV4();
    const createdAt = yield* now;
    const row = yield* serialized(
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
        return row;
      }),
    );
    yield* refreshRegistry;
    // A failure here removes what was made; a crash leaves the row, which the repair finishes.
    const made = yield* Effect.gen(function* () {
      yield* ensureFolder(id).pipe(
        Effect.mapError(failed("The assistant's folder could not be made")),
      );
      return yield* ensureConversation(row, input.modelSelection);
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM assistants WHERE id = ${id}`.pipe(Effect.ignore);
          yield* fs.remove(folderOf(id), { recursive: true, force: true }).pipe(Effect.ignore);
          yield* refreshRegistry.pipe(Effect.ignore);
        }),
      ),
    );
    return toAssistant(made);
  });

  const update = Effect.fn("Assistants.update")(function* (input: UpdateAssistantInput) {
    const row = yield* requireRow(input.id);
    const name = input.name ?? row.name;
    const avatar = input.avatar === undefined ? row.avatar : input.avatar;
    yield* sql`UPDATE assistants SET name = ${name}, avatar = ${avatar} WHERE id = ${row.id}`.pipe(
      Effect.mapError(dbFailed),
    );
    yield* refreshRegistry;
    if (name !== row.name) {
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
    const restored = { ...row, archived_at: null };
    yield* applyReach(restored);
    return toAssistant(restored);
  });

  const remove = Effect.fn("Assistants.remove")(function* (id: string) {
    const row = yield* requireRow(id);
    yield* refuseDefault(row, "deleted");
    yield* setThreadArchived(row, true);
    // Rows first: a crash before the folder goes leaves a folder without a row, which the repair
    // moves aside rather than reviving the assistant.
    yield* serialized(sql`DELETE FROM assistants WHERE id = ${id}`.pipe(Effect.mapError(dbFailed)));
    yield* refreshRegistry;
    yield* fs
      .remove(folderOf(id), { recursive: true, force: true })
      .pipe(Effect.mapError(failed("The assistant's folder could not be removed")));
  });

  const readFile = Effect.fn("Assistants.readFile")(function* (
    id: string,
    file: AssistantFileName,
  ) {
    yield* requireRow(id);
    const content = yield* readContent(path.join(folderOf(id), file)).pipe(
      Effect.mapError(failed(`${file} could not be read`)),
    );
    return { content, hash: yield* hashOf(content) };
  });

  const writeFile: Assistants["Service"]["writeFile"] = Effect.fn("Assistants.writeFile")(
    function* (input) {
      yield* requireRow(input.id);
      const target = path.join(folderOf(input.id), input.file);
      return yield* serialized(
        Effect.gen(function* () {
          const current = yield* readContent(target).pipe(
            Effect.mapError(failed(`${input.file} could not be read`)),
          );
          const currentHash = yield* hashOf(current);
          if (currentHash !== input.expectedHash) {
            return yield* new PatchyAssistantError({
              reason: "stale_file",
              message: `${input.file} changed since it was read, perhaps by the assistant itself. Read it again before saving.`,
              currentHash,
            });
          }
          // Written beside it and renamed over it, so an agent never reads half a file.
          const temporary = `${target}.${yield* random.uuidV4()}.tmp`;
          yield* fs.makeDirectory(path.dirname(target), { recursive: true });
          yield* fs.writeFileString(temporary, input.content);
          yield* fs.rename(temporary, target);
          return { content: input.content, hash: yield* hashOf(input.content) };
        }).pipe(
          Effect.catchTags({
            PlatformError: failed(`${input.file} could not be saved`),
          }),
        ),
      );
    },
  );

  const listSkills = Effect.fn("Assistants.listSkills")(function* (id: string) {
    yield* requireRow(id);
    const folder = folderOf(id);
    return readAssistantSkills(folder).map((skill): AssistantSkill => ({
      ...skill,
      path: path.join(folder, SKILLS_DIR, skill.slug, SKILL_FILE),
    }));
  });

  const reachOf = Effect.fn("Assistants.reachOf")(function* (row: AssistantRow) {
    const thread = yield* findThread(row.thread_id);
    const tools = yield* knownTools(row, thread);
    const scopes = yield* scopesOf(row.id);
    const scope = (kind: ScopeRow["kind"], name: string) =>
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
          enabled:
            own !== undefined ? own.enabled === 1 : row.is_default === 1 && server.settingsEnabled,
        };
      }),
      skills: tools.skills.map((skill) => {
        const own = scope("skill", skill.name);
        return {
          name: skill.name,
          summary: skill.description ?? "",
          definedBy: "provider" as const,
          enabled: own !== undefined ? own.enabled === 1 : skill.settingsEnabled,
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
    if (row.archived_at === null) yield* applyReach(row);
    return yield* reachOf(row);
  });

  const repairOne = Effect.fn("Assistants.repairOne")(function* (row: AssistantRow) {
    yield* ensureFolder(row.id);
    const repaired = yield* ensureConversation(row);
    yield* setThreadArchived(repaired, repaired.archived_at !== null);
    if (repaired.archived_at === null) yield* applyReach(repaired);
  });

  const moveOrphansAside = Effect.fn("Assistants.moveOrphansAside")(function* (
    known: ReadonlySet<string>,
  ) {
    for (const name of yield* fs.readDirectory(root)) {
      if (!UUID.test(name) || known.has(name)) continue;
      const aside = path.join(root, ORPHANED_DIR, name);
      yield* fs.makeDirectory(path.join(root, ORPHANED_DIR), { recursive: true });
      yield* fs.remove(aside, { recursive: true, force: true });
      yield* fs.rename(folderOf(name), aside);
      yield* Effect.logWarning("Moved aside an assistant folder that has no assistant", {
        folder: aside,
      });
    }
  });

  const repair = Effect.gen(function* () {
    yield* fs.makeDirectory(root, { recursive: true });
    const all = yield* rows;
    yield* moveOrphansAside(new Set(all.map((row) => row.id)));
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
    yield* refreshRegistry;
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Assistants were not repaired", cause)),
    Effect.withSpan("Assistants.repair"),
  );

  // A record that waited for a busy conversation, or for a server that just appeared in settings.
  const applyFor = (threadId: string | undefined) =>
    rows.pipe(
      Effect.flatMap((all) =>
        Effect.forEach(
          all.filter(
            (row) =>
              row.archived_at === null && (threadId === undefined || row.thread_id === threadId),
          ),
          applyReach,
          { discard: true },
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("An assistant's reach was not applied", cause),
      ),
    );

  yield* refreshRegistry;
  Patchy.setAssistantSource(assistantInstructionsForFolder);
  yield* Effect.addFinalizer(() => Effect.sync(() => Patchy.setAssistantSource(undefined)));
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
    list: Effect.map(rows, (all) => all.map(toAssistant)),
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
