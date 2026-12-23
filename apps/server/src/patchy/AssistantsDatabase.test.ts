// oxlint-disable effecttsgo/node-builtin-import -- builds and inspects real database files on disk.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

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

// Every migration this build ships, and one id past them that only a newer build would write.
const KNOWN_LEDGER = [
  "1_SchemaVersion",
  "2_Assistants",
  "3_Schedules",
  "4_TidyConversations",
  "5_ConnectionReach",
  "6_RunTitles",
  "7_Proposals",
  "8_AssistantPictures",
  "9_ScheduleChecks",
  "10_ConnectionGrants",
  "11_ConnectionGrantUsage",
  "12_BackgroundPermissions",
  "13_RunRecovery",
];
const NEWER = AssistantsDatabase.LATEST_MIGRATION_ID + 1;
const NEWER_BUILD = `INSERT INTO assistants_migrations (migration_id, name) VALUES (${NEWER}, 'FromANewerBuild'); PRAGMA user_version = ${NEWER};`;

const checkDirOf = (filename: string) =>
  NodePath.join(NodePath.dirname(filename), AssistantsDatabase.CHECK_DIR);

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

const readLedger = (filename: string) => {
  const db = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
  const ledger = db
    .prepare("SELECT migration_id, name FROM assistants_migrations ORDER BY migration_id")
    .all()
    .map((row) => `${String(row.migration_id)}_${String(row.name)}`);
  const header = db.prepare("PRAGMA user_version").get();
  db.close();
  return { ledger, userVersion: Number(header?.user_version) };
};

it.effect("creates the database on a fresh home with its own ledger and nothing else", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      const opened = yield* open(filename);
      assert.isTrue(NodeFS.existsSync(filename));
      assert.deepEqual(opened.ledger, KNOWN_LEDGER);
      assert.deepEqual(opened.tables, [
        "applied_defaults",
        "assistant_connection_reach",
        "assistant_pictures",
        "assistant_proposals",
        "assistant_resets",
        "assistant_runs",
        "assistant_schedule_links",
        "assistant_scopes",
        "assistants",
        "assistants_migrations",
        "connection_grant_usage",
        "connection_grants",
      ]);
      // Every migration keeps the header in step with the ledger.
      assert.equal(opened.userVersion, AssistantsDatabase.LATEST_MIGRATION_ID);
    }),
  ),
);

it.effect("moves Patchy's switch into the reach table: on is everything, off stays off", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      // A home at schema 4, with only the tables later migrations need.
      const before = new NodeSqlite.DatabaseSync(filename);
      before.exec(`
        CREATE TABLE assistants_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL);
        INSERT INTO assistants_migrations (migration_id, name) VALUES
          (1, 'SchemaVersion'), (2, 'Assistants'), (3, 'Schedules'), (4, 'TidyConversations');
        CREATE TABLE assistants (id TEXT PRIMARY KEY NOT NULL);
        CREATE TABLE assistant_scopes (
          assistant_id TEXT NOT NULL REFERENCES assistants (id) ON DELETE CASCADE,
          kind TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL,
          PRIMARY KEY (assistant_id, kind, name)
        );
        CREATE TABLE assistant_schedule_links (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL);
        CREATE TABLE assistant_runs (run_thread_id TEXT, id TEXT PRIMARY KEY NOT NULL, schedule_id TEXT NOT NULL);
        INSERT INTO assistants (id) VALUES ('wren'), ('scout'), ('pip');
        INSERT INTO assistant_schedule_links VALUES ('daily', 'Daily summary');
        INSERT INTO assistant_scopes VALUES
          ('wren', 'mcp', 'patchy', 1), ('wren', 'mcp', 'github', 1),
          ('scout', 'mcp', 'patchy', 0), ('scout', 'skill', 'patchy', 1);
        PRAGMA user_version = 4;
      `);
      before.close();

      const opened = yield* open(filename);
      assert.deepEqual(opened.ledger, KNOWN_LEDGER);
      const after = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      const reach = after
        .prepare(
          "SELECT assistant_id, connection, level FROM assistant_connection_reach ORDER BY 1",
        )
        .all()
        .map((row) => `${String(row.assistant_id)} ${String(row.connection)} ${String(row.level)}`);
      const scopes = after
        .prepare("SELECT assistant_id, kind, name, enabled FROM assistant_scopes ORDER BY 1, 2")
        .all()
        .map((row) => `${String(row.assistant_id)} ${String(row.kind)} ${String(row.name)}`);
      // Existing assistants keep following chat, with their ordinary schedules unchanged.
      const model = after
        .prepare(
          "SELECT background_model_json, background_runtime_mode, watchman_model_json FROM assistants WHERE id='wren'",
        )
        .get();
      const schedule = after
        .prepare(
          "SELECT check_json, check_state_json, revision FROM assistant_schedule_links WHERE id='daily'",
        )
        .get();
      after.close();
      assert.deepEqual(
        { ...model },
        { background_model_json: null, background_runtime_mode: null, watchman_model_json: null },
      );
      assert.deepEqual({ ...schedule }, { check_json: null, check_state_json: null, revision: 0 });
      // An assistant with no switch gets no row: the default follows its thread, others are off.
      assert.deepEqual(reach, ["scout patchy off", "wren patchy all"]);
      // Only Patchy's server switch moves; other servers, and a skill that shares its name, stay.
      assert.deepEqual(scopes, ["scout skill patchy", "wren mcp github"]);
    }),
  ),
);

it.effect("keeps earlier grants without guessing which connection was used", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      yield* open(filename);
      const before = new NodeSqlite.DatabaseSync(filename);
      before.exec(`
        DROP TABLE connection_grant_usage;
        ALTER TABLE assistants DROP COLUMN background_runtime_mode;
        DROP INDEX assistant_runs_by_origin;
        ALTER TABLE assistant_runs DROP COLUMN origin_run_id;
        ALTER TABLE assistant_runs DROP COLUMN resume_at;
        DELETE FROM assistants_migrations WHERE migration_id >= 11;
        PRAGMA user_version = 10;
        ALTER TABLE connection_grants ADD COLUMN last_used_at TEXT;
        INSERT INTO connection_grants (id, label, token_hash, connections, created_at, last_used_at)
          VALUES ('shared', 'Inbox', 'hash', '[]', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
      `);
      before.close();

      yield* open(filename);
      const after = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      const grant = after.prepare("SELECT id FROM connection_grants").get();
      const usage = after.prepare("SELECT * FROM connection_grant_usage").all();
      after.close();
      assert.equal(grant?.id, "shared");
      assert.deepEqual(usage, []);
    }),
  ),
);

it.effect("reopens an existing database, clearing a killed start's check folder", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      const first = yield* open(filename);
      NodeFS.mkdirSync(checkDirOf(filename));
      NodeFS.writeFileSync(NodePath.join(checkDirOf(filename), "leftover"), "x");
      const second = yield* open(filename);
      assert.deepEqual(second, first);
      assert.isFalse(NodeFS.existsSync(checkDirOf(filename)));
    }),
  ),
);

it.effect("refuses a newer build's ledger without touching the file or a leftover WAL", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      yield* open(filename);
      writeAndCrash(filename, NEWER_BUILD);
      const before = snapshot(filename);
      assert.notEqual(before[1], "absent");

      const failure = yield* Effect.flip(open(filename));
      assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseTooNewError);
      assert.deepEqual(failure.unknownMigrations, [`${NEWER}_FromANewerBuild`]);
      assert.equal(failure.schemaVersion, NEWER);
      assert.isTrue(failure.untouched);
      assert.include(failure.message, filename);
      assert.include(failure.message, "assistants.sqlite-wal and assistants.sqlite-shm beside it");
      assert.deepEqual(snapshot(filename), before);
      assert.isFalse(NodeFS.existsSync(checkDirOf(filename)));
    }),
  ),
);

it.effect("refuses a newer schema version even when the ledger is missing or empty", () =>
  Effect.forEach(
    [
      `PRAGMA user_version = ${NEWER + 1}; CREATE TABLE newer (id INTEGER);`,
      `CREATE TABLE assistants_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL); PRAGMA user_version = ${NEWER + 1};`,
    ],
    (statements) =>
      withTempDatabase((filename) =>
        Effect.gen(function* () {
          writeAndCrash(filename, statements);
          const before = snapshot(filename);

          const failure = yield* Effect.flip(open(filename));
          assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseTooNewError);
          assert.equal(failure.schemaVersion, NEWER + 1);
          assert.deepEqual(failure.unknownMigrations, []);
          assert.deepEqual(snapshot(filename), before);
        }),
      ),
  ),
);

it.effect("refuses a WAL whose database was moved away, and leaves it as it was", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      writeAndCrash(
        filename,
        "CREATE TABLE assistants_migrations (migration_id integer PRIMARY KEY NOT NULL, created_at datetime NOT NULL DEFAULT current_timestamp, name VARCHAR(255) NOT NULL); INSERT INTO assistants_migrations (migration_id, name) VALUES (1, 'SchemaVersion');",
      );
      NodeFS.renameSync(filename, `${filename}.moved`);
      const before = snapshot(filename);
      assert.deepEqual(
        before.map((hash) => hash === "absent"),
        [true, false, false],
      );

      const failure = yield* Effect.flip(open(filename));
      assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseOrphanedWalError);
      assert.include(failure.message, filename);
      assert.include(failure.message, `${filename}-wal`);
      assert.deepEqual(snapshot(filename), before);
    }),
  ),
);

it.effect("starts fresh beside a -shm left alone, which holds no data", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      NodeFS.writeFileSync(`${filename}-shm`, Buffer.alloc(32768, 0xab));
      const opened = yield* open(filename);
      assert.deepEqual(opened.ledger, KNOWN_LEDGER);
    }),
  ),
);

it.effect("looks again after opening, and refuses a newer file swapped in after the check", () =>
  withTempDatabase((filename) =>
    Effect.gen(function* () {
      yield* open(filename);
      const newer = `${filename}.newer`;
      NodeFS.copyFileSync(filename, newer);
      const db = new NodeSqlite.DatabaseSync(newer);
      db.exec(NEWER_BUILD);
      db.close();
      const swap = Effect.sync(() => NodeFS.renameSync(newer, filename));

      const failure = yield* Effect.flip(
        Effect.scoped(AssistantsDatabase.make(filename, swap)).pipe(
          Effect.provide(NodeServices.layer),
        ),
      );
      assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseTooNewError);
      assert.isFalse(failure.untouched);
      assert.notInclude(failure.message, "was not changed");
      // Nothing migrated: the newer build's version and ledger are still there.
      assert.deepEqual(readLedger(filename), {
        ledger: [...KNOWN_LEDGER, `${NEWER}_FromANewerBuild`],
        userVersion: NEWER,
      });
    }),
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
      assert.include(failure.message, "quit Patchy, then move assistants.sqlite");
      assert.deepEqual(snapshot(filename), before);
      assert.isFalse(NodeFS.existsSync(checkDirOf(filename)));
    }),
  ),
);

it.effect.skipIf(process.getuid?.() === 0)(
  "says the check couldn't run, not that a healthy file is damaged, when it can't make the copy",
  () =>
    withTempDatabase((filename) =>
      Effect.gen(function* () {
        yield* open(filename);
        const before = snapshot(filename);
        const dir = NodePath.dirname(filename);
        NodeFS.chmodSync(dir, 0o500);

        const failure = yield* Effect.flip(open(filename)).pipe(
          Effect.ensuring(Effect.sync(() => NodeFS.chmodSync(dir, 0o700))),
        );
        assert.instanceOf(failure, AssistantsDatabase.AssistantsDatabaseCheckFailedError);
        assert.include(failure.message, filename);
        assert.include(failure.message, checkDirOf(filename));
        assert.include(failure.message, "don't move it");
        assert.deepEqual(snapshot(filename), before);
      }),
    ),
);
