import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  parsePatchyDesktopProjectFile,
  PatchyDesktopProjectFileFromJson,
} from "./patchyDesktopProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(PatchyDesktopProjectFileFromJson);

describe("PatchyDesktopProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});

describe("parsePatchyDesktopProjectFile", () => {
  it("reads project defaults from JSONC with a URL in a block comment", () => {
    expect(
      parsePatchyDesktopProjectFile(`{
        /* See https://hosted.invalid/schema/patchy-desktop.json */
        "defaultThreadEnvMode": "worktree"
      }`),
    ).toEqual({ defaultThreadEnvMode: "worktree" });
  });
});
