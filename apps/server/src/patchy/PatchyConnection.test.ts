import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { buildRuntimeInstructions } from "@patchy-desktop/provider-core/server/runtimeInstructions";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { testConnection } from "./Patchy.testkit.ts";
import { parsePatchyConnection, patchySession } from "./PatchyConnection.ts";

afterEach(() => Patchy.setPatchySession(undefined));

const file = (token: string) => JSON.stringify({ ...testConnection, mcp: { url: "x", token } });

describe("the connection file", () => {
  it("refuses a token that isn't a valid header value, without naming it", () => {
    for (const token of ["abc\ndef", "abc def", "", "tök", "a".repeat(5000)]) {
      const parsed = parsePatchyConnection(file(token));
      expect(parsed).toEqual({
        problem: "has a malformed MCP token (not a valid HTTP header value; not shown)",
      });
    }
    expect("connection" in parsePatchyConnection(file("pk_live.abc-123_XYZ"))).toBe(true);
    expect(parsePatchyConnection("{")).toEqual({ problem: "isn't a valid connection file" });
  });
});

describe("the standing instructions", () => {
  it("name Patchy MCP only for a session that has it, and say nothing while off", () => {
    Patchy.setPatchySession(patchySession(testConnection));
    const instructions = (patchy?: Patchy.PatchyInstructionsMode) =>
      buildRuntimeInstructions({ harness: "Test", patchy });
    expect(instructions("mcp")).toContain("the `patchy` MCP server acts as Jordan Lee");
    expect(instructions("off")).not.toContain("<patchy>");
    // A session without Patchy MCP, or a harness that doesn't say, is pointed at the CLI only.
    for (const text of [instructions("cli"), instructions()]) {
      expect(text).toContain("`patchy list` shows the patches Jordan Lee can open");
      expect(text).not.toContain("MCP server");
      expect(text).not.toContain("find_patches");
    }
  });
});

describe("the CLI's folder on PATH", () => {
  it("moves only that folder, spelled however Windows spells PATH", () => {
    Patchy.setPatchySession({
      ...patchySession(testConnection)!,
      binDir: "C:\\patchy\\bin",
      windows: true,
    });
    const env = { Path: "C:\\managed;C:\\patchy\\bin;C:\\Windows", PATCHY_API_URL: "" };
    expect(Patchy.withCliPath(env)).toEqual({ ...env, Path: "C:\\managed;C:\\Windows" });
    // On with the folder already there: nothing moves, not even to the front.
    const on = { ...env, PATCHY_API_URL: "http://x" };
    expect(Patchy.withCliPath(on)).toBe(on);
    expect(Patchy.withCliPath({ Path: "C:\\managed", PATCHY_API_URL: "http://x" }).Path).toBe(
      "C:\\patchy\\bin;C:\\managed",
    );
    // No Patchy variable in the environment: left alone.
    expect(Patchy.withCliPath({ Path: "C:\\patchy\\bin" })).toEqual({ Path: "C:\\patchy\\bin" });
  });
});
