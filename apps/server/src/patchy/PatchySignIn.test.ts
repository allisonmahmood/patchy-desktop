import { describe, expect, it } from "vite-plus/test";

import { patchesOf, refusalOf } from "./PatchyAccount.ts";
import { readMessage, REFUSALS, refusalResponse } from "./PatchyForward.ts";
import { readCallback } from "./PatchySignIn.ts";

/** A JSON answer made here, read back. */
const bodyOf = (response: ReturnType<typeof refusalResponse>): unknown =>
  response.body._tag === "Uint8Array"
    ? JSON.parse(new TextDecoder().decode(response.body.body))
    : undefined;

const expected = { state: "s".repeat(43), issuer: "https://cloud.patchyhq.com" };
const at = (query: string, path = "/callback") => new URL(`http://127.0.0.1:51234${path}?${query}`);
const ok = `state=${expected.state}&iss=${encodeURIComponent(expected.issuer)}`;

describe("the sign-in's callback", () => {
  it("takes the code only from this attempt's answer, from Patchy itself", () => {
    expect(readCallback("GET", at(`code=pwc_1&${ok}`), expected)).toEqual({
      kind: "code",
      code: "pwc_1",
    });
  });

  it("ignores other paths and methods, and keeps waiting through a stray state", () => {
    expect(readCallback("GET", at(`code=pwc_1&${ok}`, "/favicon.ico"), expected).kind).toBe(
      "other",
    );
    expect(readCallback("POST", at(`code=pwc_1&${ok}`), expected).kind).toBe("other");
    for (const query of [
      `code=pwc_1&iss=${encodeURIComponent(expected.issuer)}`,
      `code=pwc_1&state=other&iss=${encodeURIComponent(expected.issuer)}`,
      `code=pwc_1&${ok}&state=${expected.state}`,
    ]) {
      expect(readCallback("GET", at(query), expected).kind).toBe("stray");
    }
  });

  it("refuses an answer that doesn't name Patchy's exact issuer, or brings no code", () => {
    for (const query of [
      `code=pwc_1&state=${expected.state}`,
      `code=pwc_1&state=${expected.state}&iss=${encodeURIComponent("https://cloud.patchyhq.com/")}`,
      `code=pwc_1&state=${expected.state}&iss=${encodeURIComponent("https://evil.example")}`,
      `${ok}`,
      `code=&${ok}`,
      `code=a&code=b&${ok}`,
    ]) {
      expect(readCallback("GET", at(query), expected).kind).toBe("failed");
    }
  });

  it("reads a no as the person's, and any other error as a failure", () => {
    expect(readCallback("GET", at(`error=access_denied&${ok}`), expected)).toEqual({
      kind: "denied",
      error: "access_denied",
    });
    expect(readCallback("GET", at(`error=server_error&${ok}`), expected)).toEqual({
      kind: "denied",
      error: "server_error",
    });
  });
});

describe("what Patchy's answers mean for the app", () => {
  it("knows agent access off from Patchy's refusal, and nothing else from a result", () => {
    const off = {
      isError: true,
      structuredContent: {
        error: {
          code: "agent_access_off",
          from: "patchy",
          message: "Agent access is off at Brightline.",
        },
      },
    };
    expect(refusalOf(off)).toEqual({
      code: "agent_access_off",
      message: "Agent access is off at Brightline.",
    });
    expect(refusalOf({ ...off, isError: false })).toBeUndefined();
    expect(refusalOf({ isError: true, content: [] })).toBeUndefined();
  });

  it("lists find_patches' patches by address, tools first as tier 2", () => {
    const patches = patchesOf({
      actingFor: { person: "Jordan Lee", company: "Brightline" },
      patches: [
        {
          name: "new-business",
          description: "Pipeline",
          owner: "Allison",
          address: "http://x/brightline/new-business",
          tools: ["list_deals"],
        },
        {
          name: "harbor-pine-kickoff",
          description: null,
          owner: "Priya",
          address: "http://x/brightline/harbor-pine-kickoff",
          tools: [],
        },
      ],
    });
    expect(patches.map((patch) => [patch.id, patch.title, patch.tier, patch.description])).toEqual([
      ["http://x/brightline/new-business", "New Business", 2, "Pipeline"],
      ["http://x/brightline/harbor-pine-kickoff", "Harbor Pine Kickoff", 1, ""],
    ]);
  });

  it("answers an agent in Patchy's own shapes, never with Patchy's 401", () => {
    const modern = readMessage(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "find_patches",
          _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
        },
      }),
    );
    expect(bodyOf(refusalResponse(modern, REFUSALS.ended))).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: {
        resultType: "complete",
        content: [{ type: "text", text: REFUSALS.ended }],
        isError: true,
      },
    });
    const list = refusalResponse(
      readMessage(JSON.stringify({ jsonrpc: "2.0", id: "a", method: "tools/list" })),
      REFUSALS.notSignedIn,
    );
    expect(list.status).toBe(200);
    expect(bodyOf(list)).toEqual({
      jsonrpc: "2.0",
      id: "a",
      error: { code: -32603, message: REFUSALS.notSignedIn },
    });
    const notification = refusalResponse(
      readMessage(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })),
      REFUSALS.offline,
    );
    expect(notification.status).toBe(202);
  });
});
