import * as NodeSqliteClient from "@patchy-desktop/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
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
] as const;

export const LATEST_MIGRATION_ID = Math.max(...migrations.map(([id]) => id));

const startFresh =
  "To start fresh, quit Patchy, move that file and any -wal and -shm files next to it out of the folder, and start Patchy again.";

export class AssistantsDatabaseTooNewError extends Schema.TaggedError<AssistantsDatabaseTooNewError>()(
  "AssistantsDatabaseTooNewError",
  {
    path: Schema.String,
    schemaVersion: Schema.Number,
    unknownMigrations: Schema.Array(Schema.String),
    latestKnown: Schema.Number,
  },
) {
  override get message(): string {
    const migrations =
      this.unknownMigrations.length === 0
        ? ""
        : `, migrations ${this.unknownMigrations.join(", ")}`;
    return `A newer version of Patchy wrote the database at ${this.path} (schema version ${this.schemaVersion}${migrations}; this version knows up to ${this.latestKnown}), so Patchy cannot start. Start the newer version again. ${startFresh} The file was not changed.`;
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

// What an existing file says about its schema. SQLite writes the -shm index even on a read-only
// open, and a read-write close checkpoints a leftover WAL into the file, so this reads a copy.
const inspect = Effect.fn("AssistantsDatabase.inspect")(
  function* (filename: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const copy = path.join(yield* fs.makeTempDirectoryScoped(), ASSISTANTS_DATABASE_FILE);
    yield* fs.copyFile(filename, copy);
    if (yield* fs.exists(`${filename}-wal`)) yield* fs.copyFile(`${filename}-wal`, `${copy}-wal`);
    const sql = yield* openClient(copy, true);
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
  },
  Effect.scoped,
  (effect, filename) =>
    Effect.mapError(
      effect,
      (cause) => new AssistantsDatabaseUnreadableError({ path: filename, cause }),
    ),
);

// Refuses a file a newer build wrote (by its header or its ledger) before anything opens it for writing.
const refuseNewer = Effect.fn("AssistantsDatabase.refuseNewer")(function* (filename: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(filename))) return;
  const { schemaVersion, recorded } = yield* inspect(filename);
  const known = new Set(migrations.map(([id, name]) => `${id}_${name}`));
  const unknownMigrations = recorded.filter((migration) => !known.has(migration));
  if (schemaVersion > LATEST_MIGRATION_ID || unknownMigrations.length > 0) {
    return yield* new AssistantsDatabaseTooNewError({
      path: filename,
      schemaVersion,
      unknownMigrations,
      latestKnown: LATEST_MIGRATION_ID,
    });
  }
});

/** Opens and migrates the database at `filename`; the connection closes with the scope. */
export const make = Effect.fn("AssistantsDatabase.make")(function* (filename: string) {
  yield* refuseNewer(filename);
  const sql = yield* openClient(filename, false);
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
