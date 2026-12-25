#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, patchy-desktop/no-global-process-runtime -- A one-shot build; synchronous Node APIs keep it small.
// Puts Patchy on an iPad or iPhone (pnpm patchy:ipad; PATCHY.md › On an iPad or iPhone). Needs a
// Mac with Apple silicon, Xcode 27 with an Apple ID signed in, and Bun. Run it in Terminal on that
// Mac's own unlocked screen, since macOS keeps the account locked otherwise. A free Apple ID is
// enough: the app then stops opening after 7 days, until this runs again.
//
//   pnpm patchy:ipad                 builds, signs and installs on the plugged-in device
//   pnpm patchy:ipad --simulator     the same release build on the open simulator, unsigned
//   pnpm patchy:ipad --team <id>     the Apple team to sign as, when Xcode knows several
//   pnpm patchy:ipad --device <name> which device, when several are here
//
// The base's Xcode project is never edited. This makes ios/Patchy.xcodeproj from it, with Patchy's
// name and ids and without what a free team can't sign and this app doesn't use: push, Sign in with
// Apple, associated domains, and the widget and share extensions. Every edit must match, so a base
// sync that moves one stops here and says which.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const app = NodePath.resolve(import.meta.dirname, "../apps/mobile-nitro");
const ios = NodePath.join(app, "ios");

interface Team {
  readonly id: string;
  /** Known to be paid. Anything else signs as a free team, whose ids can't be taken back. */
  readonly paid: boolean;
}

function fail(message: string): never {
  console.error(`\npatchy:ipad: ${message}`);
  process.exit(1);
}

/** The command-line tools alone can't build an app, so Xcode itself is used wherever it is selected. */
function developerDir(): string {
  const selected = process.env.DEVELOPER_DIR ?? "/Applications/Xcode.app/Contents/Developer";
  if (!NodeFS.existsSync(NodePath.join(selected, "usr/bin/xcodebuild"))) {
    fail("Install Xcode from the App Store and open it once.");
  }
  return selected;
}

/** `edit` applied to `text`, which must hold `find` exactly `count` times. */
function replaced(text: string, find: string | RegExp, by: string, count: number): string {
  const pattern =
    typeof find === "string" ? new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g") : find;
  const found = [...text.matchAll(pattern)].length;
  if (found !== count) {
    fail(`The base's Xcode project changed: expected ${count} of ${String(find)}, found ${found}.`);
  }
  return text.replace(pattern, () => by);
}

/** Patchy's own Xcode project, from the base's. Pure, so a base sync can be checked without a Mac. */
export function patchyProject(base: string, bundleId: string): string {
  let text = base;
  // Neither extension is built or embedded.
  text = replaced(
    text,
    /^\t*D[12]0000043080000000000001 \/\* PBXTargetDependency \*\/,\n/gm,
    "",
    2,
  );
  text = replaced(
    text,
    /^\t*D00000013080000000000001 \/\* Embed Foundation Extensions \*\/,\n/gm,
    "",
    1,
  );
  text = replaced(
    text,
    "CODE_SIGN_ENTITLEMENTS = ReactNitro/ReactNitro.entitlements;",
    "CODE_SIGN_ENTITLEMENTS = Patchy/Patchy.entitlements;",
    2,
  );
  text = replaced(
    text,
    'INFOPLIST_FILE = "ReactNitro/Info.plist";',
    'INFOPLIST_FILE = "Patchy/Info.plist";',
    2,
  );
  text = replaced(
    text,
    /PRODUCT_BUNDLE_IDENTIFIER = com\.patchyhq\.mobile(?:\.dev)?;/g,
    `PRODUCT_BUNDLE_IDENTIFIER = ${bundleId};`,
    2,
  );
  // The name in iOS's own sign-in prompt, which Xcode otherwise takes from the base's product name.
  // The module keeps its name, which the app's scenes are found by.
  text = replaced(
    text,
    /(?<=INFOPLIST_FILE = "Patchy\/Info\.plist";[\s\S]{0,1200}?)PRODUCT_NAME = "\$\(TARGET_NAME\)";/g,
    "PRODUCT_MODULE_NAME = ReactNitro;\n\t\t\t\tPRODUCT_NAME = Patchy;",
    2,
  );
  // Apple's privacy manifest joins the app's resources, next to the base's images.
  const add = (after: string, line: string) => {
    text = replaced(text, after, `${after}\n${line}`, 1);
  };
  const file = "E10000023080000000000001 /* PrivacyInfo.xcprivacy */";
  const resource = "E10000013080000000000001 /* PrivacyInfo.xcprivacy in Resources */";
  add(
    "/* Begin PBXBuildFile section */",
    `\t\t${resource} = {isa = PBXBuildFile; fileRef = ${file}; };`,
  );
  add(
    "/* Begin PBXFileReference section */",
    `\t\t${file} = {isa = PBXFileReference; lastKnownFileType = text.xml; path = Patchy/PrivacyInfo.xcprivacy; sourceTree = "<group>"; };`,
  );
  add("B8A55E023070000000000001 /* NitroUIImages.xcassets */,", `\t\t\t\t${file},`);
  add(
    "B8A55E013070000000000001 /* NitroUIImages.xcassets in Resources */,",
    `\t\t\t\t${resource},`,
  );
  return replaced(
    text,
    /APP_DISPLAY_NAME = "?PatchyDesktopNitro(?: Dev)?"?;/g,
    "APP_DISPLAY_NAME = Patchy;",
    // The app's own two, and the share extension's, which isn't built.
    4,
  );
}

/** What iOS shows when the app first asks, and none of the base's development-only entries. */
export function patchyInfoPlist(base: string): string {
  let text = base;
  text = replaced(
    text,
    /(?<=<key>NSCameraUsageDescription<\/key>\s*<string>)[^<]*/g,
    "Patchy uses the camera to scan the QR code on your computer and to take photos you attach.",
    1,
  );
  text = replaced(
    text,
    /(?<=<key>NSLocalNetworkUsageDescription<\/key>\s*<string>)[^<]*/g,
    "Patchy connects to your computer.",
    1,
  );
  return replaced(text, /\s*<key>NSBonjourServices<\/key>\s*<array>[\s\S]*?<\/array>/g, "", 1);
}

function writeProject(bundleId: string): void {
  const from = NodePath.join(ios, "ReactNitro.xcodeproj");
  const to = NodePath.join(ios, "Patchy.xcodeproj");
  const schemes = "xcshareddata/xcschemes";
  NodeFS.rmSync(to, { recursive: true, force: true });
  NodeFS.mkdirSync(NodePath.join(to, schemes), { recursive: true });
  const read = (path: string) => NodeFS.readFileSync(path, "utf8");
  NodeFS.writeFileSync(
    NodePath.join(to, "project.pbxproj"),
    patchyProject(read(NodePath.join(from, "project.pbxproj")), bundleId),
  );
  NodeFS.writeFileSync(
    NodePath.join(to, schemes, "Patchy.xcscheme"),
    read(NodePath.join(from, schemes, "ReactNitro.xcscheme")).replaceAll(
      "ReactNitro.xcodeproj",
      "Patchy.xcodeproj",
    ),
  );
  NodeFS.writeFileSync(
    NodePath.join(ios, "Patchy/Info.plist"),
    patchyInfoPlist(read(NodePath.join(ios, "ReactNitro/Info.plist"))),
  );
}

function main(): void {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    fail("This needs a Mac with Apple silicon.");
  }
  const env = { ...process.env, DEVELOPER_DIR: developerDir() };
  const args = process.argv.slice(2);
  const simulator = args.includes("--simulator");
  const option = (name: string) => {
    const at = args.indexOf(name);
    if (at === -1) return undefined;
    return args[at + 1] ?? fail(`${name} needs a value.`);
  };
  const log = NodePath.join(app, ".nitro/patchy-build.log");
  NodeFS.mkdirSync(NodePath.dirname(log), { recursive: true });

  const output = (command: string, commandArgs: ReadonlyArray<string>) =>
    NodeChildProcess.spawnSync(command, commandArgs, { env, encoding: "utf8" });
  /** Runs a long step with its output in the log, which a failure points at. */
  const step = (title: string, command: string, commandArgs: ReadonlyArray<string>) => {
    console.log(title);
    const file = NodeFS.openSync(log, "a");
    const result = NodeChildProcess.spawnSync(command, commandArgs, {
      cwd: app,
      env,
      stdio: ["ignore", file, file],
    });
    NodeFS.closeSync(file);
    return result.status === 0;
  };
  const buildErrors = () => {
    const lines = NodeFS.readFileSync(log, "utf8").split("\n");
    if (lines.some((line) => line.includes("User interaction is not allowed"))) {
      return [
        "macOS kept your Apple account locked. Run this in Terminal on this Mac's own screen, with",
        "the screen unlocked. It can't work over SSH or from an agent.",
      ].join("\n");
    }
    const errors = lines.filter((line) => /(?:^|\s)error:/.test(line)).slice(-6);
    return `${errors.join("\n")}\nThe whole log: ${log}`;
  };

  /** The teams this Mac can sign as: the ones Xcode lists, and the ones its certificates name. */
  const teams = (): ReadonlyArray<Team> => {
    const found = new Map<string, Team>();
    const certificates = output("security", [
      "find-certificate",
      "-a",
      "-c",
      "Apple Development",
      "-p",
    ]);
    for (const pem of certificates.stdout.match(/-----BEGIN[\s\S]*?-----END CERTIFICATE-----/g) ??
      []) {
      const subject = new NodeCrypto.X509Certificate(pem).subject;
      const id = /^OU=([A-Z0-9]{10})$/m.exec(subject)?.[1];
      if (id !== undefined) found.set(id, { id, paid: false });
    }
    const listed = NodeChildProcess.spawnSync(
      "plutil",
      ["-extract", "IDEProvisioningTeamByIdentifier", "json", "-o", "-", "-"],
      {
        input: output("defaults", ["export", "com.apple.dt.Xcode", "-"]).stdout,
        encoding: "utf8",
      },
    );
    if (listed.status === 0) {
      const byAccount = JSON.parse(listed.stdout) as Record<
        string,
        ReadonlyArray<{
          readonly teamID: string;
          readonly isFreeProvisioningTeam?: boolean | number;
        }>
      >;
      for (const team of Object.values(byAccount).flat()) {
        const paid = team.isFreeProvisioningTeam === false || team.isFreeProvisioningTeam === 0;
        found.set(team.teamID, { id: team.teamID, paid });
      }
    }
    return [...found.values()];
  };

  NodeFS.rmSync(log, { force: true });
  let signing: ReadonlyArray<string>;
  let destination: string;
  let bundleId = "com.patchyhq.mobile";
  let device: { readonly udid: string; readonly name: string } | undefined;
  if (simulator) {
    destination = "generic/platform=iOS Simulator";
    signing = ["ARCHS=arm64", "CODE_SIGN_IDENTITY=-", "CODE_SIGNING_REQUIRED=NO"];
  } else {
    device = pluggedInDevice(env, option("--device"));
    const chosen = option("--team");
    const known = teams();
    const team =
      chosen !== undefined
        ? (known.find((entry) => entry.id === chosen) ?? { id: chosen, paid: false })
        : known.length === 1
          ? known[0]
          : undefined;
    if (team === undefined) {
      fail(
        known.length === 0
          ? [
              "No Apple certificate on this Mac yet. In Xcode, open Settings › Apple Accounts, choose",
              "your account, then Manage Certificates › + › Apple Development. Then run this again.",
            ].join("\n")
          : `Xcode knows several teams. Run again with --team and one of: ${known.map((entry) => entry.id).join(", ")}`,
      );
    }
    // An id a free team registers can't move to a paid one, so the app's real id stays unused by it.
    if (!team.paid) bundleId = `com.patchyhq.mobile.${team.id.toLowerCase()}`;
    destination = `id=${device.udid}`;
    signing = [
      `DEVELOPMENT_TEAM=${team.id}`,
      "-allowProvisioningUpdates",
      "-allowProvisioningDeviceRegistration",
    ];
  }

  writeProject(bundleId);
  if (!step("Preparing…", "pnpm", ["run", "prepare:native"])) fail(buildErrors());
  const products = NodePath.join(app, ".nitro/patchy-build");
  const built = step("Building. The first time takes about ten minutes…", "xcodebuild", [
    "-project",
    "ios/Patchy.xcodeproj",
    "-scheme",
    "Patchy",
    "-configuration",
    "Release",
    "-destination",
    destination,
    "-derivedDataPath",
    products,
    "-skipPackagePluginValidation",
    "-skipMacroValidation",
    ...signing,
    "build",
  ]);
  if (!built) fail(buildErrors());
  const bundle = NodePath.join(
    products,
    `Build/Products/Release-${simulator ? "iphonesimulator" : "iphoneos"}/Patchy.app`,
  );

  if (device === undefined) {
    if (output("xcrun", ["simctl", "install", "booted", bundle]).status !== 0) {
      fail("Open a simulator first (Xcode › Open Developer Tool › Device Hub).");
    }
    output("xcrun", ["simctl", "launch", "booted", bundleId]);
    console.log("Patchy is open in the simulator.");
    return;
  }
  console.log(`Installing on ${device.name}…`);
  const installed = output("xcrun", [
    "devicectl",
    "device",
    "install",
    "app",
    "--device",
    device.udid,
    bundle,
  ]);
  if (installed.status !== 0) fail(`${installed.stdout}\n${installed.stderr}`);
  const launched = output("xcrun", [
    "devicectl",
    "device",
    "process",
    "launch",
    "--device",
    device.udid,
    bundleId,
  ]);
  console.log(
    launched.status === 0
      ? `Patchy is open on ${device.name}.`
      : [
          `Patchy is on ${device.name}. The first time, allow it there:`,
          "Settings › General › VPN & Device Management › your Apple ID › Trust. Then open Patchy.",
        ].join("\n"),
  );
}

interface ListedDevice {
  readonly deviceProperties: { readonly name?: string; readonly developerModeStatus?: string };
  readonly hardwareProperties: {
    readonly udid?: string;
    readonly platform?: string;
    /** `simulated` for the simulators, which Apple's tool lists beside real devices. */
    readonly reality?: string;
  };
  readonly connectionProperties: {
    /** `unavailable` for a device this Mac knows that isn't here. */
    readonly tunnelState?: string;
    readonly pairingState?: string;
    /** `wired` on a cable, `localNetwork` over Wi-Fi. */
    readonly transportType?: string;
  };
}

/**
 * The iPads and iPhones to choose from, out of everything Apple's tool lists: the one `asked` for by
 * name or id, else those on a cable, else those on this Mac's network.
 */
export function devicesHere(
  listed: ReadonlyArray<ListedDevice>,
  asked?: string,
): ReadonlyArray<ListedDevice> {
  const here = listed.filter(
    ({ connectionProperties, hardwareProperties }) =>
      /^(?:iOS|iPadOS)$/.test(hardwareProperties.platform ?? "") &&
      hardwareProperties.reality !== "simulated" &&
      connectionProperties.tunnelState !== "unavailable",
  );
  if (asked !== undefined) {
    return here.filter(
      ({ deviceProperties, hardwareProperties }) =>
        deviceProperties.name === asked || hardwareProperties.udid === asked,
    );
  }
  const wired = here.filter((device) => device.connectionProperties.transportType === "wired");
  return wired.length > 0 ? wired : here;
}

/** The one iPad or iPhone to install on. */
function pluggedInDevice(
  env: NodeJS.ProcessEnv,
  asked: string | undefined,
): { readonly udid: string; readonly name: string } {
  const file = NodePath.join(NodeOS.tmpdir(), `patchy-devices-${process.pid}.json`);
  const devicectl = (args: ReadonlyArray<string>) => {
    const { status, stderr } = NodeChildProcess.spawnSync(
      "xcrun",
      ["devicectl", ...args, "--json-output", file],
      { env, encoding: "utf8" },
    );
    const json =
      status === 0 && NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : undefined;
    NodeFS.rmSync(file, { force: true });
    return { json, stderr };
  };
  const listing = devicectl(["list", "devices"]);
  if (listing.json === undefined) {
    fail(`Xcode couldn't list devices. Open Xcode once, then run this again.\n${listing.stderr}`);
  }
  const { result } = JSON.parse(listing.json) as {
    readonly result: { readonly devices: ReadonlyArray<ListedDevice> };
  };
  const devices = devicesHere(result.devices, asked);
  const [device, another] = devices;
  const udid = device?.hardwareProperties.udid;
  if (device === undefined || udid === undefined) {
    fail(
      asked === undefined
        ? "Plug the iPad into this Mac with a cable, unlock it and tap Trust. Then run this again."
        : `No device here is called ${asked}.`,
    );
  }
  if (another !== undefined) {
    const names = devices.map((entry) => `"${entry.deviceProperties.name ?? "unnamed"}"`);
    fail(`Several devices are here. Run again with --device and one of: ${names.join(", ")}`);
  }
  if (device.connectionProperties.pairingState !== "paired") {
    fail("Unlock the iPad and tap Trust. Then run this again.");
  }
  // The list repeats what each device said when this Mac last reached it, so Developer Mode still
  // reads as off right after it is turned on. Ask the device itself.
  const details = devicectl(["device", "info", "details", "--device", udid, "--timeout", "30"]);
  const { deviceProperties } =
    details.json === undefined
      ? device
      : (JSON.parse(details.json) as { readonly result: ListedDevice }).result;
  if (deviceProperties.developerModeStatus === "disabled") {
    fail(
      [
        "On the iPad, turn on Settings › Privacy & Security › Developer Mode. It restarts. Unlock it,",
        "tap Turn On and enter its passcode. Then run this again. If Developer Mode isn't listed there,",
        "open Xcode › Open Developer Tool › Device Hub with the iPad plugged in, then look again.",
        ...(details.json === undefined
          ? ["If it's already on, keep the iPad unlocked and plugged in, and run this again."]
          : []),
      ].join("\n"),
    );
  }
  return { udid, name: device.deviceProperties.name ?? "the device" };
}

if (import.meta.main) main();
