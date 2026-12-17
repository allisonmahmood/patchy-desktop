import { describe, expect, it } from "vite-plus/test";

import { patchesOf, refusalOf } from "./PatchyAccount.ts";
import { readMessage, REFUSALS, refusalResponse } from "./PatchyForward.ts";
import {
  endpointsAllowed,
  handoffAllowed,
  handoffOf,
  readCallback,
  signInRoute,
} from "./PatchySignIn.ts";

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
      ok,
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

  it("drops malformed drawings individually without losing access to any patch", () => {
    const icon = { background: "#aabbcc", path: "M.5 0L1e1 1Z" };
    const patches = patchesOf({
      actingFor: { person: "Jordan Lee", company: "Brightline" },
      patches: [
        { ...icon, path: "M0 0<script>" },
        { ...icon, background: "url(https://other.invalid)" },
        { ...icon, cutout: "M0 0" + "L2 2".repeat(256) },
        { ...icon, path: 12 },
        icon,
      ].map((drawing, index) => ({
        name: `tool-${index}`,
        address: `http://x/brightline/tool-${index}`,
        owner: "Priya",
        icon: drawing,
        canEditIcon: index === 0 ? true : "false",
      })),
    });
    expect(patches.map((patch) => patch.icon)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      icon,
    ]);
    expect(patches.filter((patch) => patch.canEditIcon).map((patch) => patch.name)).toEqual([
      "tool-0",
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

describe("where discovery lets credentials go", () => {
  const production = {
    issuer: "https://cloud.patchyhq.com",
    authorizationEndpoint: "https://cloud.patchyhq.com/oauth/authorize",
    tokenEndpoint: "https://cloud.patchyhq.com/oauth/token",
    resource: "https://cloud.patchyhq.com/mcp",
  };
  const dev = {
    issuer: "http://brightline.localhost:31390",
    authorizationEndpoint: "http://brightline.localhost:31390/oauth/authorize",
    tokenEndpoint: "http://127.0.0.1:31390/oauth/token",
    resource: "http://brightline.localhost:31390/mcp",
  };

  it("keeps the code, the tokens and the door with the instance", () => {
    expect(endpointsAllowed("https://cloud.patchyhq.com", production)).toBe(true);
    expect(endpointsAllowed("http://brightline.localhost:31390", dev)).toBe(true);
    for (const moved of [
      { tokenEndpoint: "https://evil.example/oauth/token" },
      { tokenEndpoint: "https://cloud.patchyhq.com.evil.example/oauth/token" },
      { tokenEndpoint: "http://127.0.0.1:443/oauth/token" },
      { issuer: "https://evil.example" },
      { resource: "https://cloud.patchyhq.com/elsewhere" },
      { authorizationEndpoint: "https://evil.example/oauth/authorize" },
    ]) {
      expect(endpointsAllowed("https://cloud.patchyhq.com", { ...production, ...moved })).toBe(
        false,
      );
    }
    // Only a dev instance's own port on 127.0.0.1, at the documented path.
    expect(
      endpointsAllowed("http://brightline.localhost:31390", {
        ...dev,
        tokenEndpoint: "http://127.0.0.1:9999/oauth/token",
      }),
    ).toBe(false);
  });
});

describe("signing in through the person's own browser", () => {
  const clientId = "https://patchyhq.com/desktop/client.json";
  const dev = "http://brightline.localhost:31390";

  it("goes through the browser only when the instance names this app's own client", () => {
    expect(signInRoute(clientId, clientId)).toBe("browser");
    expect(signInRoute(null, clientId)).toBe("embedded");
    for (const other of [
      "https://patchyhq.com/desktop/client.json/",
      "https://claude.ai/oauth/claude-code-client-metadata",
      "",
    ]) {
      expect(signInRoute(other, clientId)).toBe("embedded");
    }
  });

  it("reads the window's sign-in from the exchange: an address, each error, or neither", () => {
    const tokens = { access_token: "a", refresh_token: "r", expires_in: 3600 };
    const address = "https://accounts.patchyhq.com/v1/tickets/accept?ticket=t";
    expect(
      handoffOf({ ...tokens, patchy_browser_sign_in: address }, "https://cloud.patchyhq.com"),
    ).toEqual({ kind: "address", url: address });
    expect(handoffOf({ ...tokens, patchy_browser_sign_in_error: "unavailable" }, dev)).toEqual({
      kind: "error",
      reason: "unavailable",
    });
    expect(handoffOf({ ...tokens, patchy_browser_sign_in_error: "rate_limited" }, dev)).toEqual({
      kind: "error",
      reason: "rate_limited",
    });
    // A reason Patchy didn't name yet reads as unavailable; an address beside an error isn't used.
    expect(handoffOf({ ...tokens, patchy_browser_sign_in_error: "later" }, dev)).toEqual({
      kind: "error",
      reason: "unavailable",
    });
    expect(
      handoffOf(
        {
          ...tokens,
          patchy_browser_sign_in: `${dev}/dev/browser-sign-in?ticket=t`,
          patchy_browser_sign_in_error: "unavailable",
        },
        dev,
      ).kind,
    ).toBe("error");
    expect(handoffOf(tokens, dev)).toEqual({ kind: "none" });
    expect(handoffOf(undefined, dev)).toEqual({ kind: "none" });
    expect(handoffOf({ ...tokens, patchy_browser_sign_in: 7 }, dev)).toEqual({
      kind: "error",
      reason: "refused",
    });
  });

  it("opens an address only as https, or plain http on the instance's own loopback origin", () => {
    expect(handoffAllowed(`${dev}/dev/browser-sign-in?ticket=t`, dev)).toBe(true);
    expect(
      handoffAllowed("https://accounts.example.com/sign-in?t=1", "https://cloud.patchyhq.com"),
    ).toBe(true);
    for (const [address, instance] of [
      ["http://brightline.localhost:9999/dev/browser-sign-in?ticket=t", dev],
      ["http://127.0.0.1:31390/dev/browser-sign-in?ticket=t", dev],
      ["http://cloud.patchyhq.com/sign-in", "https://cloud.patchyhq.com"],
      ["http://evil.example/sign-in", "http://evil.example"],
      ["https://user:pass@accounts.example.com/sign-in", "https://cloud.patchyhq.com"],
      ["javascript:alert(1)", dev],
      ["file:///etc/passwd", dev],
      ["not a url", dev],
    ]) {
      expect(handoffAllowed(address!, instance!)).toBe(false);
    }
  });
});
