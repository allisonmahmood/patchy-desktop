#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-date -- A one-shot build; synchronous Node APIs keep it small.
// Builds the Android app people install (pnpm patchy:android; PATCHY.md › On Android). Needs Linux
// on x86-64 or a Mac with Apple silicon, a JDK 17, the Android SDK and Bun.
//
//   pnpm patchy:android              the signed APK, in release/, to send to someone
//   pnpm patchy:android --install    the same, and installs it on the connected phone
//   pnpm patchy:android --emulator   the same release build on the open emulator, with the debug key
//
// What is sent holds code for phones alone (arm64), which leaves out a third of its size.
//
// An APK installs over an older one only when both carry the same key, so every APK that leaves this
// machine is signed with Patchy's one key and checked against RELEASE_CERTIFICATE. The key stays
// outside Git, in ~/.config/patchy-android (or PATCHY_ANDROID_KEY_DIR): release.jks and password.txt.
// Losing it means everyone has to delete the app and pair again.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** The SHA-256 of the certificate every shared APK carries. Public: it only proves which key signed. */
const RELEASE_CERTIFICATE = "0995c060dabc42a68a39314d7a9c1de6fd07113ecbb4b6dee088057bb4ab7780";

const KEY_ALIAS = "patchy";
const APP_ID = "com.patchyhq.mobile";

const root = NodePath.resolve(import.meta.dirname, "..");
const app = NodePath.join(root, "apps/mobile-nitro");
const log = NodePath.join(app, ".nitro/patchy-android-build.log");

function fail(message: string): never {
  console.error(`\npatchy:android: ${message}`);
  process.exit(1);
}

/**
 * When it was built, in UTC: `name` is what About shows, and `code` is what Android compares, which
 * has to rise with every build, from any machine. Minutes since 1970 do, within Android's limit.
 */
export function versionAt(now: Date): { readonly name: string; readonly code: number } {
  const clock = now.toISOString().slice(11, 16).replace(":", "");
  return {
    name: `${now.getUTCFullYear()}.${now.getUTCMonth() + 1}.${now.getUTCDate()}-${clock}`,
    code: Math.floor(now.getTime() / 60_000),
  };
}

function androidHome(): string {
  const home = NodeOS.homedir();
  const found = [
    process.env.ANDROID_HOME,
    NodePath.join(home, "Android/Sdk"),
    NodePath.join(home, "Library/Android/sdk"),
  ].find((path) => path !== undefined && NodeFS.existsSync(NodePath.join(path, "build-tools")));
  return (
    found ?? fail("Install the Android SDK (platform 36, build-tools 36) or set ANDROID_HOME.")
  );
}

interface Key {
  readonly file: string;
  readonly password: string;
}

function releaseKey(): Key {
  const folder =
    process.env.PATCHY_ANDROID_KEY_DIR ?? NodePath.join(NodeOS.homedir(), ".config/patchy-android");
  const file = NodePath.join(folder, "release.jks");
  const passwordFile = NodePath.join(folder, "password.txt");
  if (!NodeFS.existsSync(file) || !NodeFS.existsSync(passwordFile)) {
    fail(
      [
        `Patchy's signing key isn't in ${folder}. Copy release.jks and password.txt there from the`,
        "machine that has them. Don't make a new one: phones refuse an update signed with another key.",
        "To try the app on an emulator, run this with --emulator.",
      ].join("\n"),
    );
  }
  return { file, password: NodeFS.readFileSync(passwordFile, "utf8").trim() };
}

function main(): void {
  const args = process.argv.slice(2);
  const unknown = args.find((arg) => !["--install", "--emulator"].includes(arg));
  if (unknown !== undefined) fail(`Unknown option ${unknown}.`);
  const emulator = args.includes("--emulator");
  if (emulator && args.includes("--install")) fail("Choose --install or --emulator.");
  const sdk = androidHome();
  const key = emulator ? undefined : releaseKey();
  const version = versionAt(new Date());

  const java = NodeChildProcess.spawnSync(
    process.env.JAVA_HOME === undefined ? "java" : NodePath.join(process.env.JAVA_HOME, "bin/java"),
    ["-version"],
    { encoding: "utf8" },
  );
  if (!/version "17\./.test(java.stderr ?? "")) fail("Install a JDK 17 and point JAVA_HOME at it.");

  const env: NodeJS.ProcessEnv = { ...process.env, ANDROID_HOME: sdk };
  // Gradle takes the key from these alone, and falls back to the debug key without them.
  delete env.NITRO_ANDROID_KEYSTORE_PATH;
  if (key !== undefined) {
    env.NITRO_ANDROID_KEYSTORE_PATH = key.file;
    env.NITRO_ANDROID_KEYSTORE_PASSWORD = key.password;
    env.NITRO_ANDROID_KEY_ALIAS = KEY_ALIAS;
    env.NITRO_ANDROID_KEY_PASSWORD = key.password;
  }

  NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });
  NodeFS.rmSync(log, { force: true });
  /** Runs a long step with its output in the log, which a failure points at. */
  const step = (
    title: string,
    command: string,
    commandArgs: ReadonlyArray<string>,
    cwd: string,
  ) => {
    console.log(title);
    const file = NodeFS.openSync(log, "a");
    const { status, error } = NodeChildProcess.spawnSync(command, commandArgs, {
      cwd,
      env,
      stdio: ["ignore", file, file],
    });
    NodeFS.closeSync(file);
    if (status === 0) return;
    if (error !== undefined) fail(`${command} didn't start. ${error.message}`);
    const text = NodeFS.readFileSync(log, "utf8");
    // Gradle's own account of it, else the compiler's errors, else whatever came last.
    const reason = /^\* What went wrong:\n([\s\S]*?)\n\n/m.exec(text)?.[1];
    const errors = text.split("\n").filter((line) => /^e: |error:/.test(line));
    const said = [...errors.slice(-8), ...(reason === undefined ? [] : [reason])];
    fail(`${(said.length > 0 ? said : [text.slice(-1500)]).join("\n")}\nThe whole log: ${log}`);
  };
  /** A tool's output, or a failure naming it. */
  const read = (command: string, commandArgs: ReadonlyArray<string>) => {
    const result = NodeChildProcess.spawnSync(command, commandArgs, { env, encoding: "utf8" });
    return result.status === 0
      ? result.stdout
      : fail(`${NodePath.basename(command)} failed.\n${result.stderr || result.stdout}`);
  };

  step("Preparing…", "pnpm", ["run", "prepare:native"], app);
  step(
    "Building. The first time takes about fifteen minutes…",
    NodePath.join(app, "android/gradlew"),
    [
      ":app:assembleRelease",
      `-PnitroVersionCode=${version.code}`,
      `-PnitroVersionName=${version.name}`,
      ...(emulator ? [] : ["-PnitroUIAbis=arm64-v8a"]),
    ],
    NodePath.join(app, "android"),
  );

  const built = NodePath.join(app, "android/app/build/outputs/apk/release/app-release.apk");
  const buildTools = NodePath.join(sdk, "build-tools");
  const tools = NodePath.join(
    buildTools,
    NodeFS.readdirSync(buildTools)
      .toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }))
      .at(-1) ?? fail("The Android SDK has no build-tools."),
  );
  const badging = read(NodePath.join(tools, "aapt2"), ["dump", "badging", built]);
  if (!badging.includes(`package: name='${APP_ID}' versionCode='${version.code}'`)) {
    fail("The APK isn't the app and version this asked for.");
  }
  if (badging.includes("application-debuggable"))
    fail("The APK can be debugged, so it can't be shared.");

  const adb = NodePath.join(sdk, "platform-tools/adb");
  if (key === undefined) {
    const serial = /^(emulator-\d+)\tdevice$/m.exec(read(adb, ["devices"]))?.[1];
    if (serial === undefined) fail("Open an emulator first.");
    read(adb, ["-s", serial, "install", "-r", built]);
    read(adb, ["-s", serial, "shell", "am", "start", "-n", `${APP_ID}/.MainActivity`]);
    console.log("Patchy is open in the emulator.");
    return;
  }

  const signers = read(NodePath.join(tools, "apksigner"), ["verify", "--print-certs", built]);
  const signer = /certificate SHA-256 digest: ([0-9a-f]{64})/.exec(signers)?.[1];
  if (signer !== RELEASE_CERTIFICATE) {
    fail("This isn't the key Patchy's APKs are signed with, so phones would refuse the update.");
  }
  const apk = NodePath.join(root, `release/Patchy-${version.name}.apk`);
  NodeFS.mkdirSync(NodePath.dirname(apk), { recursive: true });
  NodeFS.copyFileSync(built, apk);
  const size = Math.round(NodeFS.statSync(apk).size / 1_000_000);
  console.log(`${apk} (${size} MB). Send it, open it on the phone and allow the install.`);

  if (args.includes("--install")) {
    read(adb, ["-d", "install", "-r", apk]);
    console.log("Patchy is on the phone.");
  }
}

if (import.meta.main) main();
