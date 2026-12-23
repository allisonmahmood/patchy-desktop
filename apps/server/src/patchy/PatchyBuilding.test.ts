// oxlint-disable effecttsgo/node-builtin-import -- the tests build a small gzipped tarball and read the files building writes
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  buildingDirs,
  makeBuilding,
  readMachineLogin,
  renderFallbacks,
  renderLaunchers,
  saveMachineLogin,
  stageRelease,
  untarGz,
} from "./PatchyBuilding.ts";

/** A gzipped ustar archive of `entries` (a folder has no data; `type` overrides the kind). */
const tarGz = (
  entries: ReadonlyArray<{ readonly name: string; readonly data?: string; readonly type?: string }>,
) => {
  const blocks: Array<Uint8Array> = [];
  for (const entry of entries) {
    const header = new Uint8Array(512);
    const put = (text: string, at: number) => header.set(new TextEncoder().encode(text), at);
    const data = new TextEncoder().encode(entry.data ?? "");
    put(entry.name, 0);
    put("0000755\0", 100);
    put(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    put(entry.type ?? (entry.data === undefined ? "5" : "0"), 156);
    put("ustar\0", 257);
    put("        ", 148);
    const sum = header.reduce((total, byte) => total + byte, 0);
    put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  blocks.push(new Uint8Array(1024));
  return new Uint8Array(NodeZlib.gzipSync(Buffer.concat(blocks)));
};

const temporaryHome = Effect.promise(() =>
  NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "patchy-building-test-")),
);
const exists = (path: string) =>
  Effect.promise(() =>
    NodeFSP.stat(path).then(
      () => true,
      () => false,
    ),
  );

describe("the app's own CLI", () => {
  it("unpacks the package's files and folders, and refuses links and paths outside it", () => {
    const entries = untarGz(
      tarGz([
        { name: "package/" },
        { name: "package/dist/bin.js", data: "console.log('0.51.0')" },
        { name: "package/global-skill/SKILL.md", data: "# Patchy" },
      ]),
    );
    assert.deepStrictEqual(
      entries.map((entry) => entry.path),
      ["dist/bin.js", "global-skill/SKILL.md"],
    );
    assert.throws(() => untarGz(tarGz([{ name: "package/../outside.js", data: "x" }])));
    // Windows' slash and drives too: there, either could reach outside the staging folder.
    for (const name of [
      "package\\..\\outside.js",
      "package/dist\\..\\..\\outside.js",
      "package/C:/outside.js",
      "\\package\\outside.js",
    ]) {
      assert.throws(() => untarGz(tarGz([{ name, data: "x" }])), /outside its package/);
    }
    assert.throws(() => untarGz(tarGz([{ name: "package/link", data: "", type: "2" }])));
  });

  it("runs on the app's own runtime as Node, pinned to its instance, with its own state", () => {
    const dirs = buildingDirs("/home/person/.patchy-desktop-app");
    const launchers = renderLaunchers({
      dirs,
      release: `${dirs.releases}/0.51.0-abc`,
      instance: "https://cloud.example",
      runtime: {
        execPath: "/opt/Patchy/patchy",
        electron: true,
        windows: false,
        entry: "/opt/Patchy/server/bin.mjs",
        pnpm: undefined,
      },
    });
    assert.deepStrictEqual(Object.keys(launchers).toSorted(), [
      "patchy",
      "patchy-node",
      "patchy-node.cjs",
      "patchy-update",
    ]);
    const patchy = launchers.patchy!;
    assert.include(patchy, "unset PATCHY_API_TOKEN");
    assert.include(patchy, `export PATCHY_STATE_DIR='${dirs.state}'`);
    // The flag outranks a worktree's dev config and PATCHY_API_URL.
    assert.include(
      patchy,
      `'${dirs.releases}/0.51.0-abc/dist/bin.js' --api-url 'https://cloud.example' "$@"`,
    );
    assert.include(
      launchers["patchy-node"]!,
      "ELECTRON_RUN_AS_NODE=1 exec '/opt/Patchy/patchy' --require",
    );
    // What the CLI starts again (its dev loop drops ELECTRON_RUN_AS_NODE) comes back through it.
    assert.include(launchers["patchy-node.cjs"]!, `process.execPath = "${dirs.bin}/patchy-node"`);
    // In place of the instance's installer: the app's own staging, run by its server's entry.
    assert.include(
      launchers["patchy-update"]!,
      `ELECTRON_RUN_AS_NODE=1 exec '/opt/Patchy/patchy' '/opt/Patchy/server/bin.mjs' '__patchy-update-cli' '/home/person/.patchy-desktop-app' 'https://cloud.example'`,
    );
  });

  it("falls back on the app's runtime as node, and the build's own pnpm, only where they exist", () => {
    const dirs = buildingDirs("/home/person/.patchy-desktop");
    const runtime = {
      execPath: "/tmp/.mount_Patchy/patchy-desktop",
      electron: true,
      windows: false,
      entry: "/tmp/.mount_Patchy/resources/app.asar/apps/server/dist/bin.mjs",
      pnpm: "/tmp/.mount_Patchy/resources/pnpm/pnpm",
    };
    const fallbacks = renderFallbacks({ dirs, runtime });
    assert.include(fallbacks.node!, `exec '${dirs.bin}/patchy-node' "$@"`);
    assert.include(fallbacks.pnpm!, `exec '/tmp/.mount_Patchy/resources/pnpm/pnpm' "$@"`);
    // From source there is no pnpm of the app's own: only node.
    assert.deepStrictEqual(
      Object.keys(renderFallbacks({ dirs, runtime: { ...runtime, pnpm: undefined } })),
      ["node"],
    );
  });

  it.effect("keeps this computer's login where and as the CLI keeps its own", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      yield* saveMachineLogin(dirs.state, "https://cloud.example", {
        token: "machine-token",
        machine: { id: "mtk_1", name: "laptop" },
      });
      const file = NodePath.join(dirs.state, "credentials.json");
      const saved = JSON.parse(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8")));
      assert.deepInclude(saved.hosts["https://cloud.example"], {
        token: "machine-token",
        source: "login",
        machine: { id: "mtk_1", name: "laptop" },
      });
      assert.strictEqual((yield* Effect.promise(() => NodeFSP.stat(file))).mode & 0o777, 0o600);
      assert.deepStrictEqual(yield* readMachineLogin(dirs.state, "https://cloud.example"), {
        token: "machine-token",
        machine: { id: "mtk_1", name: "laptop" },
      });
      assert.isUndefined(yield* readMachineLogin(dirs.state, "https://other.example"));
    }),
  );
});

const INSTANCE = "https://cloud.example";
const runtime = {
  execPath: process.execPath,
  electron: false,
  windows: false,
  entry: undefined,
  pnpm: undefined,
};

type Answer = readonly [number, unknown];

/**
 * A fake Patchy: each path answers from `routes` (a status and a JSON body, or bytes; or an Effect
 * of one, to hold an answer back). Every call is logged and
 * marked on `events`, as every change building reports is, so a test waits on what happened.
 */
const patchy = (
  routes: Readonly<Record<string, () => Answer | Effect.Effect<Answer>>>,
  events: Queue.Queue<void>,
) => {
  const calls: Array<string> = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const path = new URL(request.url).pathname;
      const bearer = request.headers.authorization === undefined ? "" : " (bearer)";
      calls.push(`${request.method} ${path}${bearer}`);
      Queue.offerUnsafe(events, undefined);
      const route = routes[path]?.() ?? [404, {}];
      const [status, answer] = Effect.isEffect(route) ? yield* route : route;
      const body = answer instanceof Uint8Array ? answer : JSON.stringify(answer);
      const headers = { "content-type": "application/json" };
      return HttpClientResponse.fromWeb(request, new Response(body, { status, headers }));
    }),
  );
  return { http, calls };
};

/** Takes events (a request made, a change reported) until `ready` holds. */
const until = (events: Queue.Queue<void>, ready: () => boolean) =>
  Effect.gen(function* () {
    while (!ready()) yield* Queue.take(events);
  });

const started = (code: string) => () =>
  [
    201,
    {
      ok: true,
      deviceCode: `device-${code}`,
      userCode: code,
      verificationUrl: `${INSTANCE}/login/device?code=${code}`,
      verificationUrlBare: `${INSTANCE}/login/device`,
      interval: 5,
      expiresAt: "2999-01-01T00:00:00Z",
    },
  ] as const;

describe("adding this computer", () => {
  it.effect("polls at Patchy's pace, slows down when told, and keeps the login once approved", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      const events = yield* Queue.unbounded<void>();
      const answers = [{ status: "pending" }, { status: "slow_down" }, { status: "pending" }];
      const fake = patchy(
        {
          "/api/release": () => [503, {}],
          "/api/login/device": started("ABCD-EFGH"),
          "/api/login/device/token": () => [
            200,
            answers.shift() ?? {
              ok: true,
              status: "complete",
              token: "machine-token",
              machine: { id: "mtk_1", name: "laptop" },
              company: { handle: "brightline", name: "Brightline" },
              user: { email: "jordan@brightline.studio" },
              expiresAt: "2999-01-01T00:00:00Z",
            },
          ],
          "/api/me": () => [
            200,
            { user: { id: "u1", email: "jordan@brightline.studio", name: "Jordan Lee" } },
          ],
        },
        events,
      );
      const building = yield* makeBuilding({
        http: fake.http,
        instance: () => INSTANCE,
        dirs,
        runtime,
        changed: () => Queue.offerUnsafe(events, undefined),
      });
      yield* building.setUp;
      yield* until(events, () => building.status().approval !== null);
      assert.deepStrictEqual(building.status().approval, {
        userCode: "ABCD-EFGH",
        verificationUrl: `${INSTANCE}/login/device?code=ABCD-EFGH`,
      });
      const polls = () => fake.calls.filter((call) => call.endsWith("/token")).length;
      // Every 5 seconds, then every 10 once Patchy says slow down.
      for (const [seconds, expected] of [
        [5, 1],
        [5, 2],
        [5, 2],
        [5, 3],
        [10, 4],
      ] as const) {
        yield* TestClock.adjust(`${seconds} seconds`);
        if (expected > polls()) yield* until(events, () => polls() >= expected);
        assert.strictEqual(polls(), expected);
      }
      yield* until(events, () => building.status().account !== null);
      assert.deepStrictEqual(yield* readMachineLogin(dirs.state, INSTANCE), {
        token: "machine-token",
        machine: { id: "mtk_1", name: "laptop" },
      });
      // Approved, and who it builds as said; the CLI itself couldn't be fetched here.
      assert.deepInclude(building.status(), {
        state: "failed",
        account: { name: "Jordan Lee", email: "jordan@brightline.studio" },
      });
    }),
  );

  it.effect("a refusal stops it, and closing it part-way leaves it to finish later", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      const events = yield* Queue.unbounded<void>();
      let refuse = true;
      const fake = patchy(
        {
          "/api/release": () => [503, {}],
          "/api/login/device": started("WXYZ-1234"),
          "/api/login/device/token": () =>
            refuse
              ? [410, { ok: false, error: "Denied.", code: "denied" }]
              : [200, { status: "pending" }],
        },
        events,
      );
      const building = yield* makeBuilding({
        http: fake.http,
        instance: () => INSTANCE,
        dirs,
        runtime,
        changed: () => Queue.offerUnsafe(events, undefined),
      });
      yield* building.setUp;
      yield* until(events, () => building.status().approval !== null);
      yield* TestClock.adjust("5 seconds");
      yield* until(events, () => building.status().approval === null);
      // Refused: nothing waits on the person, and no login was kept.
      assert.isUndefined(yield* readMachineLogin(dirs.state, INSTANCE));
      refuse = false;
      yield* building.setUp;
      yield* until(events, () => building.status().approval !== null);
      assert.strictEqual(building.status().approval?.userCode, "WXYZ-1234");
      yield* building.cancel;
      assert.isNull(building.status().approval);
    }),
  );

  it.effect("signing out ends this computer's login and keeps which page is which patch", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      const events = yield* Queue.unbounded<void>();
      const login = { token: "machine-token", machine: { id: "m", name: "n" } };
      yield* saveMachineLogin(dirs.state, INSTANCE, login);
      const patches = NodePath.join(dirs.state, "patches.json");
      yield* Effect.promise(() => NodeFSP.writeFile(patches, "{}"));
      let answer = 200;
      const fake = patchy(
        { "/api/logout": () => [answer, { ok: true, alreadyRevoked: false }] },
        events,
      );
      const building = yield* makeBuilding({
        http: fake.http,
        // The connection had already ended: the login ends at the origin it was saved under.
        instance: () => undefined,
        dirs,
        runtime,
        changed: () => {},
      });
      assert.strictEqual(yield* building.end, "ended");
      assert.deepStrictEqual(fake.calls, ["POST /api/logout (bearer)"]);
      assert.isUndefined(yield* readMachineLogin(dirs.state, INSTANCE));
      // The next publish of the same page updates its patch rather than making another.
      assert.isTrue(yield* exists(patches));
      // Unconfirmed, it says so; the login goes either way.
      yield* saveMachineLogin(dirs.state, INSTANCE, login);
      answer = 500;
      assert.strictEqual(yield* building.end, "unconfirmed");
      assert.isUndefined(yield* readMachineLogin(dirs.state, INSTANCE));
      assert.isTrue(yield* exists(patches));
    }),
  );
});

/** A release named `version` whose CLI prints `prints` for --version, as Patchy serves it. */
const release = (version: string, prints = version) => {
  const tarball = tarGz([
    { name: "package/dist/bin.js", data: `console.log(${JSON.stringify(prints)})` },
  ]);
  const digest = NodeCrypto.createHash("sha512").update(tarball).digest("base64");
  const pkg = { tarball: "/cli.tgz", integrity: `sha512-${digest}` };
  return { tarball, answer: { release: version, package: pkg } };
};

describe("keeping the app's CLI current", () => {
  it.effect("keeps the CLI that worked when a newer release can't take its place", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      const events = yield* Queue.unbounded<void>();
      let shipped = release("0.51.0");
      const fake = patchy(
        { "/api/release": () => [200, shipped.answer], "/cli.tgz": () => [200, shipped.tarball] },
        events,
      );
      const stage = stageRelease({ http: fake.http, instance: INSTANCE, dirs, runtime });
      const version = Effect.sync(() =>
        NodeChildProcess.execFileSync(NodePath.join(dirs.bin, "patchy"), ["--version"], {
          encoding: "utf8",
        }).trim(),
      );
      const working = yield* stage;
      assert.strictEqual(yield* version, "0.51.0");
      // Patchy moves on (`patchy-update` stages this way), but what it ships doesn't run as that release.
      shipped = release("0.52.0", "0.50.0");
      assert.strictEqual((yield* Effect.flip(stage)).detail, "The CLI didn't run once unpacked.");
      assert.strictEqual(yield* version, "0.51.0");
      assert.deepStrictEqual(yield* Effect.promise(() => NodeFSP.readdir(dirs.releases)), [
        NodePath.basename(working),
      ]);
    }),
  );
});

describe("a login Patchy ended", () => {
  it.effect("still says ready until New patch asks, then Reconnect", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      const events = yield* Queue.unbounded<void>();
      yield* saveMachineLogin(dirs.state, INSTANCE, {
        token: "machine-token",
        machine: { id: "mtk_1", name: "laptop" },
      });
      const shipped = release("0.51.0");
      let me: readonly [number, unknown] = [
        200,
        { user: { id: "u1", email: "jordan@brightline.studio", name: "Jordan Lee" } },
      ];
      const fake = patchy(
        {
          "/api/release": () => [200, shipped.answer],
          "/cli.tgz": () => [200, shipped.tarball],
          "/api/me": () => me,
        },
        events,
      );
      const building = yield* makeBuilding({
        http: fake.http,
        instance: () => INSTANCE,
        dirs,
        runtime,
        changed: () => Queue.offerUnsafe(events, undefined),
      });
      yield* building.start;
      yield* until(events, () => building.status().state === "ready");
      // Disconnected from Your agents: nothing asks on its own.
      me = [401, { ok: false, error: "Unauthorized." }];
      assert.strictEqual(building.status().state, "ready");
      yield* building.recheck;
      assert.strictEqual(building.status().state, "expired");
      assert.isUndefined(building.cli());
      assert.strictEqual(fake.calls.filter((call) => call === "GET /api/me (bearer)").length, 2);
    }),
  );
});

describe("one stage at a time", () => {
  it.effect("closing setup once the computer is approved leaves the CLI's install to finish", () =>
    Effect.gen(function* () {
      const dirs = buildingDirs(yield* temporaryHome);
      const events = yield* Queue.unbounded<void>();
      const download = yield* Deferred.make<void>();
      const shipped = release("0.51.0");
      const fake = patchy(
        {
          "/api/release": () => [200, shipped.answer],
          "/cli.tgz": () => Effect.as(Deferred.await(download), [200, shipped.tarball] as const),
          "/api/login/device": started("ABCD-EFGH"),
          "/api/login/device/token": () => [
            200,
            {
              ok: true,
              status: "complete",
              token: "machine-token",
              machine: { id: "mtk_1", name: "laptop" },
              company: { handle: "brightline", name: "Brightline" },
              user: { email: "jordan@brightline.studio" },
              expiresAt: "2999-01-01T00:00:00Z",
            },
          ],
          "/api/me": () => [
            200,
            { user: { id: "u1", email: "jordan@brightline.studio", name: "Jordan Lee" } },
          ],
        },
        events,
      );
      const building = yield* makeBuilding({
        http: fake.http,
        instance: () => INSTANCE,
        dirs,
        runtime,
        changed: () => Queue.offerUnsafe(events, undefined),
      });
      yield* building.setUp;
      yield* until(events, () => building.status().approval !== null);
      yield* TestClock.adjust("5 seconds");
      // Approved while the CLI still downloads, then the view closes.
      yield* until(events, () => building.status().account !== null);
      assert.strictEqual(building.status().state, "settingUp");
      yield* building.cancel;
      yield* Deferred.succeed(download, undefined);
      yield* until(events, () => building.status().state === "ready");
      assert.isDefined(yield* readMachineLogin(dirs.state, INSTANCE));
    }),
  );

  it.effect(
    "the app and patchy-update never switch at once: the second waits, then finds it staged",
    () =>
      Effect.gen(function* () {
        const dirs = buildingDirs(yield* temporaryHome);
        const events = yield* Queue.unbounded<void>();
        const waiting = yield* Queue.unbounded<void>();
        const download = yield* Deferred.make<void>();
        const shipped = release("0.51.0");
        const fake = patchy(
          {
            "/api/release": () => [200, shipped.answer],
            "/cli.tgz": () => Effect.as(Deferred.await(download), [200, shipped.tarball] as const),
          },
          events,
        );
        const stage = stageRelease({ http: fake.http, instance: INSTANCE, dirs, runtime });
        const first = yield* Effect.forkChild(stage);
        yield* until(events, () => fake.calls.includes("GET /cli.tgz"));
        const heard = Logger.make(({ message }) => {
          if (String(message).includes("staged elsewhere")) Queue.offerUnsafe(waiting, undefined);
        });
        const second = yield* Effect.forkChild(
          stage.pipe(Effect.provide(Logger.layer([heard], { mergeWithExisting: false }))),
        );
        yield* Queue.take(waiting);
        yield* Deferred.succeed(download, undefined);
        const folder = yield* Fiber.join(first);
        yield* TestClock.adjust("1 second");
        assert.strictEqual(yield* Fiber.join(second), folder);
        // One download; the second asked for the release only once the first had switched.
        assert.deepStrictEqual(fake.calls, [
          "GET /api/release",
          "GET /cli.tgz",
          "GET /api/release",
        ]);
      }),
  );
});
