import * as NodeSqliteClient from "@patchy-desktop/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

// The desktop app's own database, `assistants.sqlite`, beside the base app's database in the
// home's state folder. It has its own migrations and its own ledger, so the base's database gains
// nothing and a base sync never meets our schema. Services that keep the app's state (assistants,
// their scopes, schedules and runs) read and write it through `sql`.

export const ASSISTANTS_DATABASE_FILE = "assistants.sqlite";

// Named apart from the base's ledger so nothing mistakes one file for the other.
const LEDGER_TABLE = "assistants_migrations";

// A private folder beside the database, for the copy the check reads; it never outlives a start.
export const CHECK_DIR = "assistants-check";

// Append only: a shipped migration's id and name never change. Each migration ends by setting
// `user_version` to its own id, so the file states its schema version to anyone without the ledger.
const migrations = [
  [
    1,
    "SchemaVersion",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA user_version = 1`;
    }),
  ],
  [
    2,
    "Assistants",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // An assistant's id names its folder, `<home>/assistants/<id>`; its conversation is a base
      // thread in a base project rooted at that folder, both made through the base's services.
      // The row comes first, so a crash leaves a row whose folder or thread the start-up repair makes.
      yield* sql`
        CREATE TABLE assistants (
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          avatar TEXT,
          is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
          project_id TEXT,
          thread_id TEXT,
          created_at TEXT NOT NULL,
          archived_at TEXT,
          -- What of IDENTITY.md and MEMORY.md its conversation was last told about.
          announced_identity TEXT NOT NULL DEFAULT '',
          announced_memory TEXT NOT NULL DEFAULT ''
        )
      `;
      yield* sql`CREATE UNIQUE INDEX assistants_one_default ON assistants (is_default) WHERE is_default = 1`;
      // What an assistant reaches, by the name the base's tools layer knows a server or skill by.
      // A server without a row follows settings for the default assistant and is off for others.
      yield* sql`
        CREATE TABLE assistant_scopes (
          assistant_id TEXT NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('mcp', 'skill')),
          name TEXT NOT NULL,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          PRIMARY KEY (assistant_id, kind, name)
        )
      `;
      yield* sql`PRAGMA user_version = 2`;
    }),
  ],
  [
    3,
    "Schedules",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A schedule on an assistant: the base's scheduled task that fires it (its id derived from
      // `patchy-schedule:<id>`, recorded before the task is made) and the hidden thread its runs
      // happen on, bound to that task. The row keeps what is needed to make the task again.
      yield* sql`
        CREATE TABLE assistant_schedule_links (
          id TEXT PRIMARY KEY NOT NULL,
          assistant_id TEXT NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          task_id TEXT NOT NULL UNIQUE,
          run_thread_id TEXT UNIQUE,
          title TEXT NOT NULL,
          when_json TEXT NOT NULL,
          skill TEXT,
          instruction TEXT,
          timeout_minutes INTEGER NOT NULL,
          enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
          created_at TEXT NOT NULL,
          -- The task's next run as last seen; when it moves on with no run, occurrences were missed.
          expected_at TEXT,
          -- Set when a delete started, so a crash finishes the delete rather than remaking the task.
          deleted_at TEXT,
          CHECK ((skill IS NULL) <> (instruction IS NULL))
        )
      `;
      // One row per run of a schedule, keyed by its run thread and the base's run id; a row with
      // status 'missed' holds occurrences that never ran, coalesced until the next run starts.
      yield* sql`
        CREATE TABLE assistant_runs (
          id TEXT PRIMARY KEY NOT NULL,
          schedule_id TEXT NOT NULL REFERENCES assistant_schedule_links (id) ON DELETE CASCADE,
          assistant_id TEXT NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          run_thread_id TEXT NOT NULL,
          base_run_id TEXT,
          trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual', 'missed')),
          status TEXT NOT NULL CHECK (status IN (
            'running', 'waiting', 'quiet', 'attention', 'unreported', 'failed', 'timed_out',
            'cancelled', 'missed'
          )),
          started_at TEXT NOT NULL,
          -- The schedule's time limit when the run started; a later edit doesn't shorten it.
          time_limit_minutes INTEGER,
          waiting_since TEXT,
          -- How it ends once the agent has stopped: asked by the person, or past its limit.
          stop_requested TEXT CHECK (stop_requested IN ('cancelled', 'timed_out')),
          finished_at TEXT,
          reported INTEGER NOT NULL DEFAULT 0 CHECK (reported IN (0, 1)),
          needs_attention INTEGER NOT NULL DEFAULT 0 CHECK (needs_attention IN (0, 1)),
          summary TEXT,
          error TEXT,
          missed_count INTEGER,
          missed_last_at TEXT,
          -- A run the person should see becomes a card in the assistant's conversation.
          card INTEGER NOT NULL DEFAULT 0 CHECK (card IN (0, 1)),
          acknowledged_at TEXT,
          UNIQUE (run_thread_id, base_run_id)
        )
      `;
      yield* sql`CREATE INDEX assistant_runs_by_schedule ON assistant_runs (schedule_id, started_at)`;
      yield* sql`CREATE INDEX assistant_runs_by_assistant ON assistant_runs (assistant_id, started_at)`;
      yield* sql`PRAGMA user_version = 3`;
    }),
  ],
  [
    4,
    "TidyConversations",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A person's message after the conversation sat idle this long starts a fresh session; null
      // never. 18 hours for every assistant, the ones already made included.
      yield* sql`ALTER TABLE assistants ADD COLUMN idle_reset_minutes INTEGER DEFAULT 1080`;
      // The person asked to start fresh; a message claims it, and gets it back if its run never starts.
      yield* sql`ALTER TABLE assistants ADD COLUMN fresh_start_armed_at TEXT`;
      // Each fresh start of a conversation, keyed by the message it starts with. Claimed when the
      // message is taken in; provisional until its run reaches the agent, removed if it never does.
      // `idle_since` is the quiet interval it ended, which one message only may claim; `armed_at`
      // the ask it used, put back if it is removed.
      yield* sql`
        CREATE TABLE assistant_resets (
          message_id TEXT PRIMARY KEY NOT NULL,
          assistant_id TEXT NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          thread_id TEXT NOT NULL,
          reason TEXT NOT NULL CHECK (reason IN ('idle', 'asked')),
          idle_since TEXT,
          armed_at TEXT,
          sent_at TEXT NOT NULL,
          run_id TEXT,
          started_at TEXT
        )
      `;
      yield* sql`
        CREATE UNIQUE INDEX assistant_resets_one_per_quiet ON assistant_resets (assistant_id, idle_since)
        WHERE idle_since IS NOT NULL
      `;
      yield* sql`CREATE INDEX assistant_resets_by_assistant ON assistant_resets (assistant_id, started_at)`;
      // The defaults Patchy sets once on a home, through the base's settings, by name.
      yield* sql`
        CREATE TABLE applied_defaults (
          name TEXT PRIMARY KEY NOT NULL,
          applied_at TEXT NOT NULL
        )
      `;
      yield* sql`PRAGMA user_version = 4`;
    }),
  ],
  [
    5,
    "ConnectionReach",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // How far an assistant reaches a connection, by name (Patchy's is `patchy`): `off`, `read`
      // or `all`. The level is checked where it is read, failing closed, so named tools and an
      // account can join without a rebuild. No row: the default follows its thread's switch, as it
      // did, and others are off.
      yield* sql`
        CREATE TABLE assistant_connection_reach (
          assistant_id TEXT NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          connection TEXT NOT NULL,
          level TEXT NOT NULL,
          PRIMARY KEY (assistant_id, connection)
        )
      `;
      // Patchy's switch moves here, so it has one record: on is everything, off stays off.
      yield* sql`
        INSERT INTO assistant_connection_reach (assistant_id, connection, level)
        SELECT assistant_id, 'patchy', CASE WHEN enabled = 1 THEN 'all' ELSE 'off' END
        FROM assistant_scopes WHERE kind = 'mcp' AND name = 'patchy'
      `;
      yield* sql`DELETE FROM assistant_scopes WHERE kind = 'mcp' AND name = 'patchy'`;
      yield* sql`PRAGMA user_version = 5`;
    }),
  ],
  [
    6,
    "RunTitles",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A run keeps its schedule's title as it was when it ran, so a later rename doesn't relabel
      // its card or what a reply to it says. Runs already kept take the title their schedule has.
      yield* sql`ALTER TABLE assistant_runs ADD COLUMN schedule_title TEXT`;
      yield* sql`
        UPDATE assistant_runs SET schedule_title = (
          SELECT title FROM assistant_schedule_links l WHERE l.id = assistant_runs.schedule_id
        )
      `;
      yield* sql`PRAGMA user_version = 6`;
    }),
  ],
  [
    7,
    "Proposals",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The cards the default assistant's proposals show in its conversation: what each one makes
      // (`card`, JSON, never changed once written), and how the person answered it. No foreign key
      // to the assistant it made: the card stays in the conversation after a delete.
      yield* sql`
        CREATE TABLE assistant_proposals (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          card TEXT NOT NULL,
          state TEXT NOT NULL,
          outcome TEXT,
          assistant_id TEXT,
          created_at TEXT NOT NULL,
          decided_at TEXT
        )
      `;
      yield* sql`CREATE INDEX assistant_proposals_thread ON assistant_proposals (thread_id)`;
      yield* sql`PRAGMA user_version = 7`;
    }),
  ],
  [
    8,
    "AssistantPictures",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Keep image bytes out of the assistant index and the agent's working folder.
      yield* sql`
        CREATE TABLE assistant_pictures (
          assistant_id TEXT PRIMARY KEY NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          png BLOB NOT NULL
        )
      `;
      yield* sql`PRAGMA user_version = 8`;
    }),
  ],
  [
    9,
    "ScheduleChecks",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE assistants ADD COLUMN background_model_json TEXT`;
      yield* sql`ALTER TABLE assistants ADD COLUMN watchman_model_json TEXT`;
      yield* sql`ALTER TABLE assistant_schedule_links ADD COLUMN check_json TEXT`;
      yield* sql`ALTER TABLE assistant_schedule_links ADD COLUMN check_state_json TEXT`;
      yield* sql`ALTER TABLE assistant_schedule_links ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`;
      yield* sql`PRAGMA user_version = 9`;
    }),
  ],
  [
    10,
    "ConnectionGrants",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TABLE connection_grants (
          id TEXT PRIMARY KEY NOT NULL,
          label TEXT NOT NULL,
          token_hash TEXT UNIQUE NOT NULL,
          connections TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        )
      `;
      yield* sql`PRAGMA user_version = 10`;
    }),
  ],
  [
    11,
    "ConnectionGrantUsage",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Some pre-release homes already have grants. A shared timestamp can't identify the connection.
      yield* sql`
        CREATE TABLE IF NOT EXISTS connection_grant_usage (
          grant_id TEXT NOT NULL REFERENCES connection_grants(id),
          server TEXT NOT NULL,
          last_used_at TEXT NOT NULL,
          PRIMARY KEY (grant_id, server)
        )
      `;
      yield* sql`PRAGMA user_version = 11`;
    }),
  ],
  [
    12,
    "BackgroundPermissions",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`ALTER TABLE assistants ADD COLUMN background_runtime_mode TEXT
        CHECK (background_runtime_mode IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access'))`;
      yield* sql`PRAGMA user_version = 12`;
    }),
  ],
  [
    13,
    "RunRecovery",
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A run stopped by a usage limit finishes later as another provider run. Its row keeps the
      // first run's id, so the late one updates that row and the card it belongs to.
      yield* sql`ALTER TABLE assistant_runs ADD COLUMN resume_at TEXT`;
      yield* sql`ALTER TABLE assistant_runs ADD COLUMN origin_run_id TEXT`;
      yield* sql`CREATE UNIQUE INDEX assistant_runs_by_origin ON assistant_runs (run_thread_id, origin_run_id)`;
      yield* sql`PRAGMA user_version = 13`;
    }),
  ],
] as const;

export const LATEST_MIGRATION_ID = Math.max(...migrations.map(([id]) => id));

const startFresh = `To start fresh, quit Patchy, then move ${ASSISTANTS_DATABASE_FILE} and any ${ASSISTANTS_DATABASE_FILE}-wal and ${ASSISTANTS_DATABASE_FILE}-shm beside it out of the folder, and start Patchy again.`;

export class AssistantsDatabaseTooNewError extends Schema.TaggedError<AssistantsDatabaseTooNewError>()(
  "AssistantsDatabaseTooNewError",
  {
    path: Schema.String,
    schemaVersion: Schema.Number,
    unknownMigrations: Schema.Array(Schema.String),
    latestKnown: Schema.Number,
    untouched: Schema.Boolean,
  },
) {
  override get message(): string {
    const migrations =
      this.unknownMigrations.length === 0
        ? ""
        : `, migrations ${this.unknownMigrations.join(", ")}`;
    return `A newer version of Patchy wrote the database at ${this.path} (schema version ${this.schemaVersion}${migrations}; this version knows up to ${this.latestKnown}), so Patchy cannot start. Start the newer version again. ${startFresh}${this.untouched ? " The file was not changed." : ""}`;
  }
}

export class AssistantsDatabaseUnreadableError extends Schema.TaggedError<AssistantsDatabaseUnreadableError>()(
  "AssistantsDatabaseUnreadableError",
  { path: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Patchy cannot read its database at ${this.path}: it is damaged or is not a SQLite database, so Patchy cannot start. ${startFresh}`;
  }
}

export class AssistantsDatabaseOrphanedWalError extends Schema.TaggedError<AssistantsDatabaseOrphanedWalError>()(
  "AssistantsDatabaseOrphanedWalError",
  { path: Schema.String, walPath: Schema.String },
) {
  override get message(): string {
    return `Patchy found ${this.walPath} but not the database it belongs to, ${this.path}, so Patchy cannot start: starting would discard that file, which can hold saved data. If you moved ${ASSISTANTS_DATABASE_FILE} aside, quit Patchy and put it back beside the -wal file. To start fresh instead, quit Patchy, then move ${ASSISTANTS_DATABASE_FILE}-wal and any ${ASSISTANTS_DATABASE_FILE}-shm beside it out of the folder, and start Patchy again.`;
  }
}

export class AssistantsDatabaseCheckFailedError extends Schema.TaggedError<AssistantsDatabaseCheckFailedError>()(
  "AssistantsDatabaseCheckFailedError",
  { path: Schema.String, checkDir: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    const reason = Predicate.isError(this.cause) ? this.cause.message : String(this.cause);
    return `Patchy could not check its database at ${this.path} before opening it, because it could not make or read a copy of it in ${this.checkDir} (${reason}), so Patchy cannot start. The database itself may be fine: don't move it. Free some disk space, or make sure Patchy can write to that folder, then start Patchy again.`;
  }
}

export class AssistantsDatabase extends Context.Service<
  AssistantsDatabase,
  { readonly sql: SqlClient.SqlClient }
>()("patchy-desktop/patchy/AssistantsDatabase") {}

const openClient = (filename: string, readonly: boolean) =>
  Layer.build(
    NodeSqliteClient.layer({
      filename,
      readonly,
      spanAttributes: {
        "db.name": ASSISTANTS_DATABASE_FILE,
        "service.name": "patchy-desktop-server",
      },
    }),
  ).pipe(Effect.map((context) => Context.get(context, SqlClient.SqlClient)));

// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const isDamaged = (error: unknown) => {
  const seen = new Set<unknown>();
  let cause = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && [11, 26].includes(cause.errcode & 0xff)) return true;
    cause = cause.cause;
  }
  return false;
};

// The schema version a file states: its header, and the migrations its ledger records.
const readSchema = Effect.fn("AssistantsDatabase.readSchema")(function* (sql: SqlClient.SqlClient) {
  const [header] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
  const ledger = yield* sql`
    SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${LEDGER_TABLE}
  `;
  const recorded =
    ledger.length === 0
      ? []
      : yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM ${sql(LEDGER_TABLE)} ORDER BY migration_id`;
  return {
    schemaVersion: header?.user_version ?? 0,
    recorded: recorded.map(({ migration_id, name }) => `${migration_id}_${name}`),
  };
});

const refuseIfAhead = (
  filename: string,
  untouched: boolean,
  { schemaVersion, recorded }: { readonly schemaVersion: number; readonly recorded: string[] },
) => {
  const known = new Set(migrations.map(([id, name]) => `${id}_${name}`));
  const unknownMigrations = recorded.filter((migration) => !known.has(migration));
  return schemaVersion > LATEST_MIGRATION_ID || unknownMigrations.length > 0
    ? Effect.fail(
        new AssistantsDatabaseTooNewError({
          path: filename,
          schemaVersion,
          unknownMigrations,
          latestKnown: LATEST_MIGRATION_ID,
          untouched,
        }),
      )
    : Effect.void;
};

// Checks an existing file on a copy, so nothing is written to it: SQLite rewrites the -shm index
// even on a read-only open, and a read-write close folds a leftover WAL into the file.
const checkCopy = Effect.fn("AssistantsDatabase.checkCopy")(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const checkDir = path.join(path.dirname(filename), CHECK_DIR);
  const copy = path.join(checkDir, ASSISTANTS_DATABASE_FILE);
  const cannotCheck = (cause: unknown) =>
    new AssistantsDatabaseCheckFailedError({ path: filename, checkDir, cause });
  const removeCheckDir = fs.remove(checkDir, { recursive: true, force: true });

  // A killed start can leave the folder behind; only one server runs per home.
  yield* removeCheckDir.pipe(Effect.mapError(cannotCheck));
  yield* fs.makeDirectory(checkDir, { mode: 0o700 }).pipe(Effect.mapError(cannotCheck));
  yield* Effect.addFinalizer(() => Effect.ignore(removeCheckDir));
  yield* Effect.gen(function* () {
    yield* fs.copyFile(filename, copy);
    if (yield* fs.exists(`${filename}-wal`)) yield* fs.copyFile(`${filename}-wal`, `${copy}-wal`);
  }).pipe(Effect.mapError(cannotCheck));
  const schema = yield* Effect.flatMap(openClient(copy, true), readSchema).pipe(
    Effect.mapError((cause) =>
      isDamaged(cause)
        ? new AssistantsDatabaseUnreadableError({ path: filename, cause })
        : cannotCheck(cause),
    ),
  );
  yield* refuseIfAhead(filename, true, schema);
}, Effect.scoped);

/**
 * Opens and migrates the database at `filename`; the connection closes with the scope.
 * `betweenCheckAndOpen` runs in the gap the second look covers; tests use it to swap the file.
 */
export const make = Effect.fn("AssistantsDatabase.make")(function* (
  filename: string,
  betweenCheckAndOpen: Effect.Effect<void> = Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(filename)) {
    yield* checkCopy(filename);
  } else if (yield* fs.exists(`${filename}-wal`)) {
    // Opening would make an empty database and discard the WAL, which can hold committed data.
    return yield* new AssistantsDatabaseOrphanedWalError({
      path: filename,
      walPath: `${filename}-wal`,
    });
  }
  // A -shm left alone only indexes a WAL that is gone and holds no data; SQLite rebuilds it.
  yield* betweenCheckAndOpen;

  const sql = yield* openClient(filename, false);
  // Second look: another process can swap the file after the check. This stops a version reset,
  // but a refusal here may already have recovered a leftover WAL into the file.
  yield* refuseIfAhead(filename, false, yield* readSchema(sql));
  // The base database's connection settings, minus what only its size or its CLI writers need.
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* Migrator.make({})({
    loader: Migrator.fromRecord(
      Object.fromEntries(migrations.map(([id, name, migration]) => [`${id}_${name}`, migration])),
    ),
    table: LEDGER_TABLE,
  }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  return { sql };
});

export const layerFromPath = (filename: string) => Layer.effect(AssistantsDatabase, make(filename));

/** The server's database: `assistants.sqlite` in the same folder as the base app's. */
export const layer = Layer.effect(
  AssistantsDatabase,
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return yield* make(path.join(stateDir, ASSISTANTS_DATABASE_FILE));
  }),
);
