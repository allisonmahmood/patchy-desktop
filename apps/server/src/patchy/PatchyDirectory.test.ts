import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, PatchyComputerUrl } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Headers } from "effect/http";

import type { Held } from "./PatchyCredentials.ts";
import { makeDirectory } from "./PatchyDirectory.ts";

const instance = "http://brightline.localhost:4000";
const pair = {
  instanceUrl: instance,
  clientId: "https://desktop.example/client.json",
  issuer: instance,
  tokenEndpoint: "http://127.0.0.1:4000/oauth/token",
  resource: instance + "/mcp",
  accessToken: "access",
  refreshToken: "refresh",
  expiresAt: Number.MAX_SAFE_INTEGER,
  person: "Jordan",
  company: "Brightline",
};
const proof = {
  environmentId: EnvironmentId.make("thinkpad"),
  proofKeyThumbprint: "a".repeat(43),
  proof: "pdp_" + "b".repeat(43),
};
const listing = { userId: "user", companyId: "company", primary: null, hosts: [] };
const isOrigin = Schema.is(PatchyComputerUrl);

const fixture = () => {
  const state: {
    held: Held;
    status: number;
    body: unknown;
    changeAccount: boolean;
    calls: number;
  } = {
    held: { kind: "pair", generation: 1, pair: { ...pair, directorySession: "a" } },
    status: 200,
    body: listing,
    changeAccount: false,
    calls: 0,
  };
  const directory = makeDirectory({
    credentials: { held: Effect.sync(() => state.held) },
    supported: Effect.succeed(true),
    forward: (request, generation) =>
      Effect.sync(() => {
        assert.strictEqual(request.url, instance + "/api/desktop/directory");
        assert.strictEqual(generation, 1);
        state.calls++;
        if (state.changeAccount)
          state.held = { kind: "pair", generation: 2, pair: { ...pair, directorySession: "b" } };
        return {
          kind: "answer" as const,
          answer: {
            headers: Headers.empty,
            status: state.status,
            text: JSON.stringify(state.body),
          },
        };
      }),
  });
  return { state, ...directory };
};

describe("Desktop computer discovery", () => {
  it("only accepts private Tailscale HTTPS origins without path, credentials or query", () => {
    assert.isTrue(isOrigin("https://work.tail-network.ts.net:4433"));
    for (const bad of [
      "http://work.tail.ts.net",
      "https://work.ts.net.example.org",
      "https://work@other.ts.net",
      "https://work.ts.net/path",
      "https://work.ts.net?x",
      "https://work.ts.net:0",
    ])
      assert.isFalse(isOrigin(bad));
  });
  it.effect(
    "separates an empty account from unavailability, missing consent, and a competing edit",
    () =>
      Effect.gen(function* () {
        const { state, updateDirectory } = fixture();
        const read = updateDirectory(1, { action: "read" });
        assert.deepStrictEqual(yield* read, { _tag: "ready", directory: listing });
        state.body = { ...listing, hosts: [{ label: "invalid" }] };
        assert.strictEqual((yield* read)._tag, "offline");
        state.status = 409;
        assert.strictEqual(
          (yield* updateDirectory(1, { action: "primary", expected: null, primary: null }))._tag,
          "conflict",
        );
        state.status = 401;
        assert.strictEqual((yield* read)._tag, "reconnect");
        state.held = { kind: "pair", generation: 1, pair };
        assert.strictEqual((yield* read)._tag, "reconnect");
        assert.strictEqual(state.calls, 4);
      }),
  );
  it.effect("a late proof cannot authorize a different sign-in on either side", () =>
    Effect.gen(function* () {
      const { state, verifyDeviceProof, updateDirectory } = fixture();
      state.body = { verified: true };
      assert.isTrue(yield* verifyDeviceProof(proof));
      state.changeAccount = true;
      assert.isFalse(yield* verifyDeviceProof(proof));
      assert.strictEqual((yield* updateDirectory(1, { action: "read" }))._tag, "unsupported");
      assert.strictEqual(state.calls, 2);
      const client = fixture();
      client.state.changeAccount = true;
      client.state.body = { proof: proof.proof };
      assert.strictEqual(
        (yield* client.updateDirectory(1, {
          action: "proof",
          environmentId: proof.environmentId,
          proofKeyThumbprint: proof.proofKeyThumbprint,
        }))._tag,
        "offline",
      );
    }),
  );
});
