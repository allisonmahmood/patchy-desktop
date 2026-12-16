import { expect, it } from "@effect/vitest";
import {
  AuthAccessTokenType,
  connectDeviceVerificationCode,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { ClientPresentation } from "../../platform/capabilities.ts";
import { ManagedRelayDpopSigner } from "../../relay/managedRelay.ts";
import { layerRemoteHttpClient } from "../../rpc/http.ts";
import { makeFakePlatform } from "../../../testkit/FakePlatform.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
} from "../catalog.ts";
import { ConnectionDriver } from "../driver.ts";
import { BearerConnectionTarget } from "../model.ts";
import * as Registry from "../registry.ts";
import { forgetAll, prepareRegistration } from "./directDevice.ts";

const environmentId = EnvironmentId.make("thinkpad");
const url = "https://thinkpad.home.ts.net:8443";
const key = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
const descriptor = () =>
  Response.json({
    label: "ThinkPad",
    environmentId,
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0",
    capabilities: { repositoryIdentity: true, accessTokenRenewal: true },
  });
const request = () =>
  Response.json({ id: "request", credential: "bound-code", expiresAt: "2026-01-01T00:03:00.000Z" });
const approved = (token_type: "DPoP" | "Bearer") =>
  Response.json({
    access_token: "key-bound",
    issued_token_type: AuthAccessTokenType,
    token_type,
    expires_in: 3600,
    scope: "orchestration:read",
  });

function setup(...responses: Response[]) {
  const calls: string[] = [];
  const proofs: string[] = [];
  const codes: string[] = [];
  const service = Layer.mergeAll(
    Layer.succeed(ManagedRelayDpopSigner, {
      thumbprint: Effect.succeed(key),
      createProof: ({ url }) => Effect.succeed(`signed-${url}`),
    }),
    Layer.succeed(ClientPresentation, { metadata: { deviceType: "desktop" } }),
    layerRemoteHttpClient((address, init) => {
      expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
      calls.push(String(address));
      if (init?.method === "POST")
        expect(init.headers).toMatchObject({ dpop: `signed-${address}` });
      return Promise.resolve(responses.shift() ?? Response.error());
    }),
  );
  const run = (origin = url, expected = environmentId) =>
    prepareRegistration({
      session: "original",
      environmentId: expected,
      url: origin,
      label: "MacBook Air",
      proof: (thumbprint) => {
        proofs.push(thumbprint);
        return Promise.resolve("pdp_" + "b".repeat(43));
      },
      onCode: (code) => codes.push(code),
    }).pipe(Effect.provide(service));
  return { calls, proofs, codes, run };
}

it.effect("only sends the account proof after the expected Tailscale host answers", () =>
  Effect.gen(function* () {
    const test = setup(descriptor());
    for (const origin of [
      "http://abc.tail.ts.net",
      "https://abc.ts.net.evil.org",
      "https://user@abc.ts.net",
      url + "/path",
    ]) {
      yield* Effect.flip(test.run(origin));
    }
    expect(test.calls).toEqual([]);
    yield* Effect.flip(test.run(url, EnvironmentId.make("different")));
    expect(test.calls).toEqual([url + "/.well-known/patchy-desktop/environment"]);
    expect(test.proofs).toEqual([]);
  }),
);

it.effect("waits for the host, then prepares only the renewable direct credential", () =>
  Effect.gen(function* () {
    const test = setup(
      descriptor(),
      request(),
      Response.json(
        {
          _tag: "EnvironmentConnectApprovalPendingError",
          code: "connect_approval_pending",
          traceId: "test",
        },
        { status: 403 },
      ),
      approved("DPoP"),
    );
    const fiber = yield* test.run().pipe(Effect.forkChild({ startImmediately: true }));
    yield* TestClock.adjust("1 second");
    expect(test.calls).toHaveLength(3);
    yield* TestClock.adjust("2 seconds");
    const registration = yield* Fiber.join(fiber);
    expect(test.proofs).toEqual([key]);
    expect(test.codes).toEqual([connectDeviceVerificationCode(key)]);
    expect(test.calls).toEqual([
      url + "/.well-known/patchy-desktop/environment",
      url + "/api/auth/direct-device",
      url + "/oauth/token",
      url + "/oauth/token",
    ]);
    expect(registration).toMatchObject({
      profile: {
        pairedOver: "patchy",
        httpBaseUrl: url + "/",
        wsBaseUrl: "wss://thinkpad.home.ts.net:8443/",
      },
      credential: { _tag: "DpopConnectionCredential", accessToken: "key-bound" },
    });
  }),
);

it.effect("never falls back to bearer on denial or a downgraded response", () =>
  Effect.gen(function* () {
    for (const response of [
      approved("Bearer"),
      Response.json(
        {
          _tag: "EnvironmentAuthInvalidError",
          code: "auth_invalid",
          reason: "invalid_credential",
          traceId: "test",
        },
        { status: 401 },
      ),
    ]) {
      const test = setup(descriptor(), request(), response);
      yield* Effect.flip(test.run());
      expect(test.calls).toHaveLength(3);
    }
  }),
);

it.effect("sign-out after an offline restart keeps manual routes at the same address", () =>
  Effect.gen(function* () {
    const platform = yield* makeFakePlatform({ initialNetworkStatus: "offline" });
    const registry = Registry.layer.pipe(
      Layer.provide(platform.makeLayer()),
      Layer.provide(
        Layer.succeed(ConnectionDriver, {
          connect: () => Effect.never,
          checkHost: () => Effect.succeed("unchecked"),
          preflight: () => Effect.succeed("unchecked"),
        }),
      ),
    );
    const direct = yield* setup(descriptor(), request(), approved("DPoP")).run();
    const manual = new BearerConnectionRegistration({
      target: new BearerConnectionTarget({ ...direct.target, connectionId: "manual" }),
      profile: new BearerConnectionProfile({
        connectionId: "manual",
        environmentId,
        label: direct.profile.label,
        httpBaseUrl: direct.profile.httpBaseUrl,
        wsBaseUrl: direct.profile.wsBaseUrl,
      }),
      credential: new BearerConnectionCredential({ token: "manual-only" }),
    });
    const save = Effect.fnUntraced(function* (manualRoute: boolean) {
      const connections = yield* Registry.EnvironmentRegistry;
      if (manualRoute) yield* connections.register(manual);
      yield* connections.register(direct);
    });
    yield* save(false).pipe(Effect.provide(registry));
    expect(yield* forgetAll("original").pipe(Effect.provide(registry))).toEqual([]);
    expect(yield* forgetAll("another").pipe(Effect.provide(registry))).toEqual([environmentId]);
    expect(platform.storage.credentials.size).toBe(0);
    yield* save(true).pipe(Effect.provide(registry));
    expect(platform.storage.credentials.size).toBe(2);
    expect(yield* forgetAll().pipe(Effect.provide(registry))).toEqual([]);
    expect(platform.storage.targetsByEnv.get(environmentId)).toEqual([manual.target]);
    expect([...platform.storage.credentials.values()]).toEqual([manual.credential]);
  }),
);
