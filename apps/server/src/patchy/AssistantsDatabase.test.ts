// @effect-diagnostics nodeBuiltinImport:off - builds and inspects real database files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
  }).pipe(
    Effect.provide(
      AssistantsDatabase.layerFromPath(filename).pipe(Layer.provide(NodeServices.layer)),
    ),
  );

// The database file and its sidecars, byte for byte.
const snapshot = (filename: string) =>
  ["", "-wal", "-shm"].map((suffix) =>
    NodeFS.existsSync(filename + suffix)
      ? NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(filename + suffix))
          .digest("hex")
      : "absent",
  );

// Another process writes in WAL mode and dies before it closes, leaving its WAL behind.
const writeAndCrash = (filename: string, statements: string) => {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    db.exec(process.argv[2]);
    process.kill(process.pid, "SIGKILL");
  `;
  NodeChildProcess.spawnSync(process.execPath, ["-e", script, filename, statements]);
};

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

it.effect("refuses a newer build's ledger without touching the file or a leftover WAL", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      yield* open(filename);
      writeAndCrash(
        filename,
        "INSERT INTO assistants_migrations (migration_id, name) VALUES (2, 'FromANewerBuild'); PRAGMA user_version = 2;",
      );
      const before = snapshot(filename);
      assert.notEqual(before[1], "absent");

      const failure = yield* Effect.flip(open(filename));
      assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseTooNewError);
      assert.deepEqual(failure.unknownMigrations, ["2_FromANewerBuild"]);
      assert.equal(failure.schemaVersion, 2);
      assert.include(failure.message, filename);
      assert.deepEqual(snapshot(filename), before);
    }),
  ),
);

it.effect("refuses a newer schema version even when the ledger is missing or empty", () =>
  Effect.forEach(
    [
      "PRAGMA user_version = 3; CREATE TABLE newer (id INTEGER);",
      "CREATE TABLE assistants_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL); PRAGMA user_version = 3;",
    ],
    (statements) =>
      withTempDatabase((filename) =>
        Effect.gen(function* () {
          writeAndCrash(filename, statements);
          const before = snapshot(filename);

          const failure = yield* Effect.flip(open(filename));
          assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseTooNewError);
          assert.equal(failure.schemaVersion, 3);
          assert.deepEqual(failure.unknownMigrations, []);
          assert.deepEqual(snapshot(filename), before);
        }),
      ),
  ),
);

it.effect("names the file and the way out when it isn't a database", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      NodeFS.writeFileSync(filename, "not a database\n".repeat(400));
      const before = snapshot(filename);

      const failure = yield* Effect.flip(open(filename));
      assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseUnreadableError);
      assert.include(failure.message, filename);
      assert.include(failure.message, "move that file");
      assert.deepEqual(snapshot(filename), before);
    }),
  ),
);
