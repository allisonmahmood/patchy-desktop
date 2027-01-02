// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- reads the project files on disk, at fixed times.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import { versionAt } from "./patchy-android.ts";

const android = NodePath.resolve(import.meta.dirname, "../apps/mobile-nitro/android/app/src");
const read = (path: string) => NodeFS.readFileSync(NodePath.join(android, path), "utf8");

describe("the Android build", () => {
  it("gives a later build a higher version, which Android needs to install it over an older one", () => {
    const first = versionAt(new Date("2027-01-02T09:05:59Z"));
    const next = versionAt(new Date("2027-01-02T09:06:00Z"));
    expect(first.name).toBe("2027.1.2-0905");
    expect(next.code).toBe(first.code + 1);
    // Android's own limit, which minutes reach in the year 5962.
    expect(next.code).toBeLessThan(2_100_000_000);
  });

  it("leaves out base widgets by the names the base still gives them", () => {
    const base = read("main/AndroidManifest.xml");
    const removed = [
      ...read("patchy/AndroidManifest.xml").matchAll(/android:name="([^"]+)" tools:node="remove"/g),
    ].map(([, name]) => name);
    expect(removed.length).toBeGreaterThan(0);
    expect(removed.filter((name) => !base.includes(`android:name="${name}"`))).toEqual([]);
  });
});
