import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  connectDeviceVerificationCode,
  EnvironmentHttpApi,
  EnvironmentId,
} from "@patchy-desktop/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import { layerTestAuth } from "../PatchyAuth.testkit.ts";
import { DirectDeviceProof } from "./DirectDeviceProof.ts";
import * as ServerConfig from "../../config.ts";
import * as EnvironmentAuth from "../EnvironmentAuth.ts";
import { makeDpopKey } from "../dpop.testkit.ts";
import * as ServerSecretStore from "../ServerSecretStore.ts";
import * as AuthHttp from "../http.ts";

import * as SessionStore from "../SessionStore.ts";

class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "patchy-direct-device-" });
const layerEnvironmentAuth = layerTestAuth.pipe(Layer.provide(layerConfig));
const layerRoutes = HttpApiBuilder.layer(AuthTestApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provide(layerConfig),
  Layer.provideMerge(
    HttpPlatform.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(Etag.layerWeak),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const decodeRequestId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: encodeJson(body),
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Patchy direct approval", (it) => {
  it.effect(
    "direct approval grants only the chosen scopes, even for an already trusted relay key",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
        const redeem = (credential: string, thumbprint?: string) =>
          auth.exchangeBootstrapCredentialForAccessToken(
            credential,
            undefined,
            { deviceType: "desktop" },
            thumbprint ? { proofKeyThumbprint: thumbprint, consumeProof: Effect.void } : undefined,
          );
        const relay = yield* auth.issueConnectCredential({
          proofKeyThumbprint: key,
          requireApproval: false,
        });
        yield* redeem(relay.credential, key);
        const input = {
          label: "MacBook Air",
          proofKeyThumbprint: key,
          verify: Effect.succeed(true),
        };
        const request = yield* auth.requestDirectDevice(input);
        expect(yield* auth.listPairingLinks()).toMatchObject([
          {
            id: request.id,
            label: input.label,
            scopes: [],
            directVerificationCode: connectDeviceVerificationCode(key),
          },
        ]);
        expect(yield* auth.approveConnectDevice(request.id)).toBe(false);
        expect(yield* auth.approveConnectDevice(request.id, [])).toBe(false);
        expect((yield* Effect.flip(redeem(request.credential, key)))._tag).toBe(
          "ServerAuthConnectApprovalPendingError",
        );
        expect(
          yield* auth.approveConnectDevice(request.id, [
            "orchestration:read",
            "orchestration:operate",
          ]),
        ).toBe(true);
        expect(yield* auth.approveConnectDevice(request.id, ["terminal:operate"])).toBe(false);
        expect(yield* auth.listPairingLinks()).toHaveLength(0);
        for (const other of [undefined, "different-key"]) {
          expect((yield* Effect.flip(redeem(request.credential, other)))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
        }
        const access = yield* redeem(request.credential, key);
        expect(access.token_type).toBe("DPoP");
        expect(access.scope.split(" ").sort()).toEqual([
          "orchestration:operate",
          "orchestration:read",
        ]);
        const { sessionId } = yield* sessions.verify(access.access_token);
        expect((yield* Effect.flip(redeem(request.credential, key)))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        yield* auth.revokeConnectDevice(key);
        yield* TestClock.adjust("2 hours");
        const renewed = yield* auth.renewAccessToken(access.access_token, key, Effect.void);
        expect(renewed.scope).toBe(access.scope);
        const live = yield* sessions
          .awaitInvalidation(sessionId, key)
          .pipe(Effect.forkChild({ startImmediately: true }));
        expect(yield* auth.revokeClient(sessionId)).toBe(true);
        yield* Fiber.join(live);
        expect(
          (yield* Effect.flip(auth.renewAccessToken(renewed.access_token, key, Effect.void)))._tag,
        ).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth)),
  );

  it.effect(
    "denial and sign-out invalidate direct grants, leaving manual and relay credentials alone",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = "Kq3vZ8sYbTn0eW1pLr5uXc7dHf9gJm2aQs4tVw6yBzE";
        const request = (verify = Effect.succeed(true)) =>
          auth.requestDirectDevice({ label: "MacBook Air", proofKeyThumbprint: key, verify });
        expect((yield* Effect.flip(request(Effect.succeed(false))))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        const redeem = (credential: string, thumbprint = key) =>
          auth.exchangeBootstrapCredentialForAccessToken(
            credential,
            undefined,
            { deviceType: "desktop" },
            { proofKeyThumbprint: thumbprint, consumeProof: Effect.void },
          );
        const denied = yield* request();
        yield* auth.revokePairingLink(denied.id);
        expect(yield* auth.approveConnectDevice(denied.id, ["filesystem:read"])).toBe(false);
        expect((yield* Effect.flip(redeem(denied.credential)))._tag).toBe(
          "ServerAuthInvalidCredentialError",
        );
        const manual = yield* redeem((yield* auth.issuePairingCredential()).credential);
        const relay = yield* redeem(
          (yield* auth.issueConnectCredential({
            proofKeyThumbprint: key,
            requireApproval: false,
          })).credential,
        );
        const approved = yield* request();
        yield* auth.approveConnectDevice(approved.id, ["filesystem:read"]);
        const direct = yield* redeem(approved.credential);
        expect(direct.scope).toBe("filesystem:read");
        const unspent = yield* request();
        yield* auth.approveConnectDevice(unspent.id, ["terminal:read"]);
        const pending = yield* auth.requestDirectDevice({
          label: "iPad",
          proofKeyThumbprint: "other",
          verify: Effect.succeed(true),
        });
        yield* auth.revokePatchyDirectAccess();
        expect(yield* auth.listPairingLinks()).toEqual([]);
        for (const [link, thumbprint] of [
          [unspent, key],
          [pending, "other"],
        ] as const) {
          expect((yield* Effect.flip(redeem(link.credential, thumbprint)))._tag).toBe(
            "ServerAuthInvalidCredentialError",
          );
        }
        expect((yield* Effect.flip(sessions.verify(direct.access_token)))._tag).toBe(
          "SessionTokenRevokedError",
        );
        yield* sessions.verify(manual.access_token);
        yield* sessions.verify(relay.access_token);
        expect(yield* auth.listConnectDevices()).toHaveLength(1);
      }).pipe(Effect.provide(layerEnvironmentAuth)),
  );

  it.effect(
    "sign-out fences outstanding Cloud verification and approvals expire within three minutes",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const request = (verify: Effect.Effect<boolean>) =>
          auth.requestDirectDevice({
            label: "MacBook Air",
            proofKeyThumbprint: "key",
            verify,
          });
        const slow = yield* Effect.flip(
          request(Effect.sleep("1 second").pipe(Effect.as(true))),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* auth.revokePatchyDirectAccess();
        yield* TestClock.adjust("1 second");
        expect((yield* Fiber.join(slow))._tag).toBe("ServerAuthInvalidCredentialError");
        const expired = yield* request(Effect.succeed(true));
        yield* TestClock.adjust("3 minutes");
        expect(yield* auth.approveConnectDevice(expired.id, ["orchestration:read"])).toBe(false);
        expect(yield* auth.listPairingLinks()).toEqual([]);
      }).pipe(Effect.provide(layerEnvironmentAuth)),
  );
});

// This web handler never opens a listener. Its proof checks use wall-clock time.
it.live(
  "direct requests require this environment, its HTTPS origin and the key verified by Cloud",
  () =>
    Effect.gen(function* () {
      const auth = yield* Layer.build(layerEnvironmentAuth);
      const sessions = Context.get(auth, SessionStore.SessionStore);
      const hostAdmin = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "desktop-bootstrap",
      });
      const remoteAdmin = yield* sessions.issue({
        method: "bearer-access-token",
        subject: "patchy-direct",
      });
      const random = yield* SecureRandom.SecureRandom;
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const context = Context.make(SecureRandom.SecureRandom, random).pipe(
        Context.add(ServerSecretStore.ServerSecretStore, secretStore),
      );
      const key = makeDpopKey();
      const host = "thinkpad.home.ts.net";
      const verified = "pdp_" + "f".repeat(43);
      const environmentId = EnvironmentId.make("thinkpad");
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1000);
      const routes = layerRoutes.pipe(
        Layer.provide(Layer.succeedContext(auth)),
        Layer.provide(
          Layer.succeed(DirectDeviceProof, {
            environmentId,
            verifyDeviceProof: (input) =>
              Effect.succeed(
                input.environmentId === environmentId &&
                  input.proof === verified &&
                  input.proofKeyThumbprint === key.thumbprint,
              ),
          }),
        ),
      );
      const path = "/api/auth/direct-device";
      const sign = (device = key) =>
        device.sign({ method: "POST", url: `https://${host}${path}`, token: "", iat });
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        (environment) =>
          Effect.promise(async () => {
            const request = (
              dpop: string,
              id: string = environmentId,
              proof = verified,
              origin = host,
            ) =>
              environment.handler(
                postJson(
                  path,
                  { environmentId: id, label: "MacBook Air", proof },
                  {
                    host: origin,
                    "x-forwarded-proto": "https",
                    dpop,
                  },
                ),
                context,
              );
            expect((await request(sign(), "other")).status).toBe(401);
            expect((await request(sign(makeDpopKey()))).status).toBe(401);
            expect((await request(sign(), environmentId, "pdp_" + "e".repeat(43))).status).toBe(
              401,
            );
            expect((await request(sign(), environmentId, verified, "example.org")).status).toBe(
              401,
            );
            const signed = sign();
            const accepted = await request(signed);
            expect(accepted.status).toBe(200);
            expect(accepted.headers.get("cache-control")).toBe("no-store");
            const result: unknown = await accepted.json();
            expect(result).toMatchObject({
              label: "MacBook Air",
              credential: expect.any(String),
            });
            expect((await request(signed)).status).toBe(401);
            const { id } = decodeRequestId(result);
            const approve = (token: string, directScopes: string[]) =>
              environment.handler(
                postJson(
                  "/api/auth/connect-devices/approve",
                  { pairingLinkId: id, directScopes },
                  { authorization: "Bearer " + token },
                ),
                context,
              );
            expect((await approve(remoteAdmin.token, ["orchestration:read"])).status).toBe(403);
            expect((await approve(hostAdmin.token, [])).status).toBe(400);
            const approval = await approve(hostAdmin.token, ["orchestration:read"]);
            expect(await approval.json()).toEqual({ approved: true });
          }),
        (environment) => Effect.promise(() => environment.dispose()),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(layerConfig),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);
