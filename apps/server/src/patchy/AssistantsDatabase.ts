import * as NodeSqliteClient from "@patchy-desktop/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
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

export class AssistantsDatabaseTooNewError extends Schema.TaggedError<AssistantsDatabaseTooNewError>()(
  "AssistantsDatabaseTooNewError",
  {
    path: Schema.String,
    unknownMigrations: Schema.Array(Schema.String),
    latestKnown: Schema.Number,
  },
) {
  override get message(): string {
    return `The Patchy database at ${this.path} records migrations this version of Patchy does not know (${this.unknownMigrations.join(", ")}; it knows up to ${this.latestKnown}), so Patchy cannot start. A newer Patchy wrote it: start that version again. To start fresh instead, quit Patchy and move that file and any -wal and -shm files next to it out of the folder. The file was not changed.`;
  }
}

export class AssistantsDatabase extends Context.Service<
  AssistantsDatabase,
  { readonly sql: SqlClient.SqlClient }
>()("patchy-desktop/patchy/AssistantsDatabase") {}

// Refuses a file whose ledger names a migration this build doesn't have, before writing anything.
const migrate = Effect.fn("AssistantsDatabase.migrate")(function* (filename: string) {
  const sql = yield* SqlClient.SqlClient;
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
  const known = new Set(migrations.map(([id, name]) => `${id}_${name}`));
  const unknownMigrations = recorded
    .map(({ migration_id, name }) => `${migration_id}_${name}`)
    .filter((migration) => !known.has(migration));
  if (unknownMigrations.length > 0) {
    return yield* new AssistantsDatabaseTooNewError({
      path: filename,
      unknownMigrations,
      latestKnown: LATEST_MIGRATION_ID,
    });
  }

  // The base database's connection settings, minus what only its size or its CLI writers need.
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  return yield* Migrator.make({})({
    loader: Migrator.fromRecord(
      Object.fromEntries(migrations.map(([id, name, migration]) => [`${id}_${name}`, migration])),
    ),
    table: LEDGER_TABLE,
  });
});

/** Opens and migrates the database at `filename`; the connection closes with the scope. */
export const make = Effect.fn("AssistantsDatabase.make")(function* (filename: string) {
  const context = yield* Layer.build(
    NodeSqliteClient.layer({
      filename,
      spanAttributes: {
        "db.name": ASSISTANTS_DATABASE_FILE,
        "service.name": "patchy-desktop-server",
      },
    }),
  );
  const sql = Context.get(context, SqlClient.SqlClient);
  yield* migrate(filename).pipe(Effect.provideService(SqlClient.SqlClient, sql));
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
