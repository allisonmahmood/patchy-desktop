// oxlint-disable effecttsgo/node-builtin-import -- reads the project files on disk.
// The iPad build is made from the base's Xcode project, so a base sync that moves something it edits
// is caught here, on any machine, before anyone plugs in a device.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { devicesHere, patchyInfoPlist, patchyProject } from "./patchy-ipad.ts";

const ios = NodePath.resolve(import.meta.dirname, "../apps/mobile-nitro/ios");
const read = (path: string) => NodeFS.readFileSync(NodePath.join(ios, path), "utf8");

describe("the iPad build", () => {
  it("makes Patchy's project from the base's, without what a free Apple ID can't sign", () => {
    const project = patchyProject(
      read("ReactNitro.xcodeproj/project.pbxproj"),
      "com.patchyhq.mobile.test",
    );
    const target = project.slice(
      project.indexOf("/* Begin PBXNativeTarget section */"),
      project.indexOf('name = "ReactNitro";'),
    );
    expect(target).not.toContain("Embed Foundation Extensions");
    expect(target).not.toContain("PBXTargetDependency");
    expect(project).not.toContain("ReactNitro/ReactNitro.entitlements");
    expect(project.match(/= com\.patchyhq\.mobile\.test;/g)).toHaveLength(2);
    // The name in iOS's own sign-in prompt.
    expect(project.match(/PRODUCT_NAME = Patchy;/g)).toHaveLength(2);
    // Defined, and listed in the app's resources.
    expect(project.match(/PrivacyInfo\.xcprivacy in Resources/g)).toHaveLength(2);
    expect(read("Patchy/Patchy.entitlements")).not.toMatch(
      /aps-environment|applesignin|associated/,
    );
  });

  it("words what iOS asks for, and drops the base's development service", () => {
    const plist = patchyInfoPlist(read("ReactNitro/Info.plist"));
    expect(plist).toContain("Patchy uses the camera to scan the QR code");
    expect(plist).not.toContain("NitroUI");
    expect(plist).not.toContain("NSBonjourServices");
  });

  it("installs on the real device on a cable, or the one asked for", () => {
    const device = (name: string, reality: string, transportType: string, tunnelState = "") => ({
      deviceProperties: { name },
      hardwareProperties: { udid: `id-${name}`, platform: "iOS", reality },
      connectionProperties: { tunnelState, transportType, pairingState: "paired" },
    });
    const wired = device("wired", "physical", "wired");
    const nearby = device("nearby", "physical", "localNetwork");
    const others = [
      device("simulator", "simulated", "sameMachine"),
      device("away", "physical", "localNetwork", "unavailable"),
    ];
    expect(devicesHere([...others, nearby, wired])).toEqual([wired]);
    expect(devicesHere([...others, nearby])).toEqual([nearby]);
    expect(devicesHere([...others, nearby, wired], "nearby")).toEqual([nearby]);
    expect(devicesHere([...others, nearby], "simulator")).toEqual([]);
  });
});
