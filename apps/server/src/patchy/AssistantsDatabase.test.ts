// @effect-diagnostics nodeBuiltinImport:off - builds and inspects real database files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as AssistantsDatabase from "./AssistantsDatabase.ts";

const withTempDatabase = <A, E>(use: (filename: string) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-assistants-db-"))),
    (dir) => use(NodePath.join(dir, AssistantsDatabase.ASSISTANTS_DATABASE_FILE)),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

// Opens the database the way the server does, and closes it again.
const open = (filename: string) =>
  Effect.gen(function* () {
    const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
    const ledger = yield* sql<{
      readonly migration_id: number;
      readonly name: string;
    }>`SELECT migration_id, name FROM assistants_migrations ORDER BY migration_id`;
    const [header] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
    `;
    return {
      ledger: ledger.map(({ migration_id, name }) => `${migration_id}_${name}`),
      userVersion: header?.user_version,
      tables: tables.map(({ name }) => name),
    };
  }).pipe(Effect.provide(AssistantsDatabase.layerFromPath(filename)));

it.effect("creates the database on a fresh home with its own ledger and nothing else", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      const opened = yield* open(filename);
      assert.isTrue(NodeFS.existsSync(filename));
      assert.deepEqual(opened.ledger, ["1_SchemaVersion"]);
      assert.deepEqual(opened.tables, ["assistants_migrations"]);
      // Every migration keeps the header in step with the ledger.
      assert.equal(opened.userVersion, AssistantsDatabase.LATEST_MIGRATION_ID);
    }),
  ),
);

it.effect("reopens an existing database without running anything again", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      const first = yield* open(filename);
      const second = yield* open(filename);
      assert.deepEqual(second, first);
    }),
  ),
);

it.effect("refuses a database a newer build migrated, and leaves it as it was", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      yield* open(filename);
      const db = new NodeSqlite.DatabaseSync(filename);
      db.exec(
        "INSERT INTO assistants_migrations (migration_id, name) VALUES (2, 'FromANewerBuild')",
      );
      db.close();

      const failure = yield* Effect.flip(open(filename));
      assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseTooNewError);
      assert.deepEqual(failure.unknownMigrations, ["2_FromANewerBuild"]);
      assert.include(failure.message, filename);

      const after = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      const rows = after.prepare("SELECT migration_id FROM assistants_migrations").all();
      after.close();
      assert.equal(rows.length, 2);
    }),
  ),
);
