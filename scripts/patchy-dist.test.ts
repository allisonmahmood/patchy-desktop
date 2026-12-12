// oxlint-disable effecttsgo/node-builtin-import -- writes throwaway files on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vite-plus/test";

import { findMachO, resolveTarget } from "./patchy-dist.ts";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it("builds for the computer it runs on: Apple silicon on a Mac unless --x64, x64 on Linux", () => {
  expect(resolveTarget("darwin", [])).toBe("darwin-arm64");
  expect(resolveTarget("darwin", ["--allow-dirty", "--x64"])).toBe("darwin-x64");
  expect(resolveTarget("linux", [])).toBe("linux-x64");
  expect(resolveTarget("linux", ["--x64"])).toBe("linux-x64");
  expect(() => resolveTarget("win32", [])).toThrow("not win32");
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
