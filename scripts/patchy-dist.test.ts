// oxlint-disable effecttsgo/node-builtin-import -- writes throwaway files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";

import { findMachO, pruneOnnxBindings, releaseVersion, resolveTarget } from "./patchy-dist.ts";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it("builds for the computer it runs on: Apple silicon on a Mac unless --x64, x64 on Linux", () => {
  expect(resolveTarget("darwin", [])).toBe("darwin-arm64");
  expect(resolveTarget("darwin", ["--allow-dirty", "--x64"])).toBe("darwin-x64");
  expect(resolveTarget("linux", [])).toBe("linux-x64");
  expect(resolveTarget("linux", ["--x64"])).toBe("linux-x64");
  expect(() => resolveTarget("win32", [])).toThrow("not win32");
});

it("accepts stable release versions and rejects tags, paths and prereleases", () => {
  expect(releaseVersion("0.2.19")).toBe("0.2.19");
  for (const invalid of ["v0.2.1", "0.2.01", "0.2.1-rc.2", "../0.2.1", ""]) {
    expect(() => releaseVersion(invalid)).toThrow("Expected a release version");
  }
});

it.each([
  ["linux-x64", ["linux/x64"]],
  ["darwin-arm64", ["darwin/arm64"]],
  ["darwin-x64", []],
] as const)("keeps only ONNX bindings for %s, even when none ship", (target, expected) => {
  const stage = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-onnx-"));
  cleanups.push(() => NodeFS.rmSync(stage, { recursive: true, force: true }));
  const bin = NodePath.join(stage, "node_modules/onnxruntime-node/bin/napi-v6");
  const platforms = ["darwin/arm64", "linux/x64", "linux/arm64", "win32/x64"];
  for (const platform of platforms) {
    NodeFS.mkdirSync(NodePath.join(bin, platform), { recursive: true });
  }
  pruneOnnxBindings(stage, target);
  expect(platforms.filter((name) => NodeFS.existsSync(NodePath.join(bin, name)))).toEqual(expected);
});

it("finds every Mach-O file, thin or universal, and nothing else", () => {
  const app = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-dist-"));
  cleanups.push(() => NodeFS.rmSync(app, { recursive: true, force: true }));
  const write = (file: string, head: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(app, file)), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(app, file),
      Buffer.concat([Buffer.from(head, "hex"), Buffer.alloc(16)]),
    );
  };
  write("Contents/MacOS/Patchy", "cffaedfe");
  write("Contents/Resources/pnpm/pnpm", "cafebabe");
  write("Contents/Resources/app.asar.unpacked/pty.node", "cefaedfe");
  write("Contents/Resources/app.asar", "04000000");
  write("Contents/Resources/icon.icns", "69636e73");
  NodeFS.writeFileSync(NodePath.join(app, "Contents/Resources/tiny"), "ab");
  NodeFS.symlinkSync("Patchy", NodePath.join(app, "Contents/MacOS/Link"));

  expect(
    findMachO(app)
      .map((file) => NodePath.relative(app, file))
      .toSorted(),
  ).toEqual([
    "Contents/MacOS/Patchy",
    "Contents/Resources/app.asar.unpacked/pty.node",
    "Contents/Resources/pnpm/pnpm",
  ]);
});
