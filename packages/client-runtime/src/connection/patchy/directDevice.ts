import {
  connectDeviceVerificationCode,
  type EnvironmentId,
  PatchyComputerUrl,
} from "@patchy-desktop/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient } from "effect/http";
import { msg } from "gt-i18n";

import { exchangeRemoteDpopAccessToken } from "../../authorization/remote.ts";
import { fetchRemoteEnvironmentDescriptor } from "../../environment/descriptor.ts";
import { deriveWsBaseUrl } from "../../environment/endpoint.ts";
import { translatableDetail } from "../../errors/translatable.ts";
import { ClientPresentation } from "../../platform/capabilities.ts";
import { ManagedRelayDpopSigner } from "../../relay/managedRelay.ts";
import {
  executeEnvironmentHttpRequest,
  makeEnvironmentHttpApiGroupClient,
} from "../../rpc/http.ts";
import {
  BearerConnectionProfile,
  BearerConnectionRegistration,
  DpopConnectionCredential,
} from "../catalog.ts";
import { orchestrationProtocolCompatibilityError } from "../compatibility.ts";
import { environmentMismatchError, mapRemoteEnvironmentError } from "../errors.ts";
import { BearerConnectionTarget, ConnectionBlockedError } from "../model.ts";
import { EnvironmentRegistry } from "../registry.ts";
import { connectionRouteId, connectionRoutes, isPairedOverPatchy } from "../routes.ts";

export interface PairInput {
  readonly session: string;
  readonly environmentId: EnvironmentId;
  readonly url: string;
  readonly label: string;
  readonly proof: (proofKeyThumbprint: string) => Promise<string>;
  readonly onCode: (code: string) => void;
}

const isComputerUrl = Schema.is(PatchyComputerUrl);

const refused = (message: string) =>
  new ConnectionBlockedError({ reason: "authentication", ...translatableDetail(message) });

/** The directory supplies only the host. This key and the host's decision authorize the session. */
export const prepareRegistration = Effect.fn("DirectDevice.prepareRegistration")(
  function* (input: PairInput) {
    const { environmentId, url, label } = input;
    if (!isComputerUrl(url)) return yield* refused(msg("Choose a Tailscale HTTPS address."));
    const httpBaseUrl = `${url}/`;
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl, hedge: false }).pipe(
      Effect.mapError(mapRemoteEnvironmentError),
    );
    if (descriptor.environmentId !== environmentId) {
      return yield* environmentMismatchError({
        expected: environmentId,
        actual: descriptor.environmentId,
      });
    }
    const incompatible = orchestrationProtocolCompatibilityError(descriptor);
    if (incompatible) return yield* incompatible;
    if (!descriptor.capabilities.accessTokenRenewal)
      return yield* refused(msg("Update Patchy on the other computer to connect."));
    const signer = yield* ManagedRelayDpopSigner;
    const thumbprint = yield* signer.thumbprint;
    const proof = yield* Effect.tryPromise({
      try: () => input.proof(thumbprint),
      catch: () => refused(msg("Patchy could not verify this computer.")),
    });
    const sign = (path: string) => signer.createProof({ method: "POST", url: url + path });
    const client = yield* makeEnvironmentHttpApiGroupClient(httpBaseUrl, "auth");
    const issued = yield* executeEnvironmentHttpRequest(
      url + "/api/auth/direct-device",
      15_000,
      client.requestDirectDevice({
        headers: { dpop: yield* sign("/api/auth/direct-device") },
        payload: { environmentId, label, proof },
      }),
    ).pipe(Effect.mapError(mapRemoteEnvironmentError));
    input.onCode(connectDeviceVerificationCode(thumbprint));
    const presentation = yield* ClientPresentation;
    const exchange = Effect.gen(function* () {
      return yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl,
        credential: issued.credential,
        clientMetadata: presentation.metadata,
        dpopProof: yield* sign("/oauth/token"),
      });
    });
    const access = yield* exchange.pipe(
      Effect.retry({
        while: (error) => error._tag === "EnvironmentConnectApprovalPendingError",
        schedule: Schedule.spaced("1500 millis"),
        times: 120,
      }),
      Effect.catchTags({
        EnvironmentAuthInvalidError: () =>
          Effect.fail(refused(msg("The connection was denied or expired."))),
      }),
    );
    if (access.token_type !== "DPoP")
      return yield* refused(msg("The computer did not return a key-bound session."));
    const route = {
      environmentId,
      connectionId: `patchy:${environmentId}`,
      label: descriptor.label,
    };
    return new BearerConnectionRegistration({
      target: new BearerConnectionTarget(route),
      profile: new BearerConnectionProfile({
        ...route,
        httpBaseUrl,
        wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
        network: "tailscale",
        pairedOver: "patchy",
        patchySession: input.session,
      }),
      credential: new DpopConnectionCredential({
        accessToken: access.access_token,
        expiresAtEpochMs: (yield* Clock.currentTimeMillis) + access.expires_in * 1000,
      }),
    });
  },
  Effect.provideService(FetchHttpClient.RequestInit, {
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  }),
  Effect.timeoutOrElse({
    duration: "3 minutes",
    orElse: () => Effect.fail(refused(msg("The connection request expired. Try again."))),
  }),
);

export const pair = Effect.fn("DirectDevice.pair")(function* (input: PairInput) {
  const registry = yield* EnvironmentRegistry;
  const registration = yield* prepareRegistration(input);
  // Let sign-out finish deleting a route even if it races its durable registration.
  if (!(yield* Effect.uninterruptible(registry.register(registration))))
    return yield* refused(msg("This computer is already managed locally."));
  yield* registry.setCompatibility(input.environmentId, null);
  yield* registry.setEnabled(input.environmentId, true);
});

export const forgetAll = Effect.fn("DirectDevice.forgetAll")(function* (keepSession?: string) {
  const registry = yield* EnvironmentRegistry;
  const removed: EnvironmentId[] = [];
  const entries = yield* SubscriptionRef.get(registry.entries);
  for (const [environmentId, entry] of entries) {
    for (const route of connectionRoutes(entry)) {
      if (isPairedOverPatchy(route)) {
        const profile = Option.getOrNull(route.profile);
        if (
          keepSession &&
          profile?._tag === "BearerConnectionProfile" &&
          profile.patchySession === keepSession
        )
          continue;
        yield* registry
          .removeRoute(environmentId, connectionRouteId(route.target))
          .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
        if (!(yield* SubscriptionRef.get(registry.entries)).has(environmentId))
          removed.push(environmentId);
      }
    }
  }
  return removed;
});
