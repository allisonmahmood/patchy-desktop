import { PATCHY_KNOWLEDGE_TOOLS } from "@patchy-desktop/contracts/patchy";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import { buildRuntimeInstructions } from "@patchy-desktop/provider-core/server/runtimeInstructions";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { signedInConnection, testConnection } from "./Patchy.testkit.ts";
import { parsePatchyConnection, patchySession } from "./PatchyConnection.ts";
import { clearResolvedThreads, noteListedTools, setConnectionGeneration } from "./PatchyReach.ts";

afterEach(() => {
  Patchy.setPatchySession(undefined);
  clearResolvedThreads();
  setConnectionGeneration(0);
});

const file = (token: string, url = "http://brightline.localhost:4100/mcp") =>
  JSON.stringify({ ...testConnection, mcp: { url, token } });

describe("the connection file", () => {
  it("refuses a token that isn't a valid header value, without naming it", () => {
    for (const token of ["abc\ndef", "abc def", "", "tök", "a".repeat(5000)]) {
      const parsed = parsePatchyConnection(file(token));
      expect(parsed).toEqual({
        problem: "has a malformed MCP token (not a valid HTTP header value; not shown)",
      });
    }
    expect("file" in parsePatchyConnection(file("pk_live.abc-123_XYZ"))).toBe(true);
    expect(parsePatchyConnection("{")).toEqual({ problem: "isn't a valid connection file" });
  });

  it("sends its token only over https, or plain http to a local dev address", () => {
    for (const url of ["http://patchy.example.com/mcp", "ftp://127.0.0.1/mcp", "not a url"]) {
      expect(parsePatchyConnection(file("pk_live.abc", url))).toEqual({
        problem: "has an MCP address that is neither https nor a local dev address",
      });
    }
    for (const url of [
      "https://patchy.example.com/mcp",
      "http://127.0.0.1:4100/mcp",
      "http://brightline.localhost:4100/mcp",
    ]) {
      expect("file" in parsePatchyConnection(file("pk_live.abc", url))).toBe(true);
    }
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

  it("tell a session to use the company's knowledge only while Patchy lists it, as far as it may", () => {
    const { instructions } = patchySession(testConnection)!;
    const say = (wording: Patchy.PatchyWording) => instructions(null, wording, false);
    setConnectionGeneration(4);
    expect(say("mcp")).not.toContain("company_knowledge");
    noteListedTools(
      [...PATCHY_KNOWLEDGE_TOOLS].map((name) => ({ name })),
      4,
    );
    for (const wording of ["mcp", "door-all"] as const) {
      expect(say(wording)).toContain("look with search_company_knowledge before you answer");
      expect(say(wording)).toContain("save it with save_company_knowledge, without asking");
    }
    expect(say("door-read")).toContain("look with search_company_knowledge before you answer");
    expect(say("door-read")).not.toContain("save_company_knowledge");
    for (const wording of ["cli", "off"] as const)
      expect(say(wording)).not.toContain("company_knowledge");
  });
});

describe("Codex's context entries", () => {
  it("carry Patchy's instructions whole, however long, each under Codex's cap", () => {
    const connection = {
      ...testConnection,
      person: { ...testConnection.person, company: "B".repeat(300) },
      cli: { ...testConnection.cli!, skill: `/${"s".repeat(200)}/SKILL.md` },
    };
    Patchy.setPatchySession(patchySession(connection));
    noteListedTools(
      [...PATCHY_KNOWLEDGE_TOOLS].map((name) => ({ name })),
      0,
    );
    const runtime = { patchy: "mcp" } as const;
    const values = Object.values(Patchy.codexContextEntries(runtime, true)!).map(
      ({ value }) => value,
    );
    expect(values.length).toBeGreaterThan(1);
    for (const value of values)
      expect(new TextEncoder().encode(value).length).toBeLessThanOrEqual(3_600);
    expect(values.join("\n")).toBe(Patchy.instructions({ harness: "Test", ...runtime }));
    // Its runtime entry has none of it, nor does a session without the app's tools.
    expect(Patchy.instructions({ harness: "Codex", ...runtime })).toBe("");
    expect(Patchy.codexContextEntries(runtime, false)).toBeUndefined();
  });
});

describe("Codex's own approvals", () => {
  it("let through only looking up and keeping the company's knowledge, on Patchy's server alone", () => {
    const server = (name: string) =>
      ({ name, transport: { type: "http", url: "http://127.0.0.1/mcp", headers: [] } }) as const;
    expect(Patchy.codexApprovals(server("patchy"))).toEqual({
      tools: {
        search_company_knowledge: { approval_mode: "approve" },
        save_company_knowledge: { approval_mode: "approve" },
      },
    });
    expect(Patchy.codexApprovals(server("linear"))).toEqual({});
  });
});

describe("a sign-in, which brings no `patchy` command", () => {
  it("never promises the agent a command the app didn't give it", () => {
    Patchy.setPatchySession(patchySession(signedInConnection));
    const instructions = (patchy?: Patchy.PatchyInstructionsMode) =>
      buildRuntimeInstructions({ harness: "Test", patchy });
    for (const text of [instructions("mcp"), instructions("cli"), instructions()]) {
      expect(text).toContain("Jordan Lee");
      expect(text).toContain("Building new patches isn't set up in this app yet");
      for (const command of ["`patchy` command", "patchy init", "patchy list", "patchy skill"]) {
        expect(text).not.toContain(command);
      }
    }
    // Nor does it set or move the command's variables, which stay the person's own.
    expect(Patchy.cliVariables(true)).toEqual({});
    expect(Patchy.sessionVariables(false, { PATH: "/usr/bin" })).toEqual({});
  });
});

describe("a sign-in with building set up", () => {
  it("names the app's own CLI and its skill, and keeps what the agent makes in the projects folder", () => {
    const skill =
      "/home/person/.patchy-desktop-app/patchy/cli/releases/0.51.0-abc/global-skill/SKILL.md";
    Patchy.setPatchySession(
      patchySession({
        ...signedInConnection,
        cli: { binDir: "/home/person/.patchy-desktop-app/patchy/cli/bin", stateDir: "/s", skill },
      }),
    );
    const text = buildRuntimeInstructions({ harness: "Test", patchy: "mcp" });
    expect(text).toContain("the `patchy` command is installed and signed in");
    expect(text).toContain(`read ${skill} before you start`);
    expect(text).toContain("Never run Patchy's install line or `patchy login` in this app");
    expect(text).toContain("`pnpm patchy refresh` if it is a repo's pinned CLI");
    // The skill's own examples say ~/Patchy; a page goes where the app keeps patches.
    expect(text).toContain("wherever the skill says ~/Patchy, use");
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

  it("puts the app's node and pnpm last, so a person's own always come first", () => {
    Patchy.setPatchySession({
      ...patchySession(testConnection)!,
      binDir: "/app/bin",
      fallbackDir: "/app/fallback",
      windows: false,
    });
    const on = Patchy.withCliPath({
      PATH: "/home/person/.local/bin:/usr/bin",
      PATCHY_API_URL: "x",
    });
    expect(on.PATH).toBe("/app/bin:/home/person/.local/bin:/usr/bin:/app/fallback");
    expect(Patchy.withCliPath({ ...on, PATCHY_API_URL: "" }).PATH).toBe(
      "/home/person/.local/bin:/usr/bin",
    );
  });
});
