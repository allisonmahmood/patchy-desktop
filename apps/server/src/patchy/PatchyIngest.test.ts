import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { patchyIngestRequest, sendsToPatchy } from "./PatchyIngest.ts";

const event = {
  uuid: "0199-uuid",
  event: "feature.used",
  timestamp: "2026-12-23T12:00:00.000Z",
  properties: { feature: "handoff" },
};

const sent = (installId: string | null) =>
  Effect.gen(function* () {
    const request = yield* patchyIngestRequest({
      schemaVersion: 2,
      tier: "minimal",
      installId,
      context: { appVersion: "0.2.26", os: "macOS" },
      events: [event],
    });
    if (request.body._tag !== "Uint8Array") assert.fail("Expected a JSON body");
    return {
      url: request.url,
      body: JSON.parse(new TextDecoder().decode(request.body.body)),
    };
  });

describe("PatchyIngest", () => {
  it.effect("sends an install's events to Patchy's project without a person profile", () =>
    Effect.gen(function* () {
      const { url, body } = yield* sent("install-hash");
      assert.equal(new URL(url).host, "us.i.posthog.com");
      assert.match(body.api_key, /^phc_/);
      assert.deepEqual(body.batch, [
        {
          uuid: event.uuid,
          event: "desktop.feature.used",
          distinct_id: "install-hash",
          timestamp: event.timestamp,
          properties: {
            appVersion: "0.2.26",
            os: "macOS",
            feature: "handoff",
            telemetryTier: "minimal",
            $process_person_profile: false,
            $geoip_disable: true,
          },
        },
      ]);
    }),
  );

  it.effect("never links feedback to the install", () =>
    Effect.gen(function* () {
      const { body } = yield* sent(null);
      assert.equal(body.batch[0].distinct_id, event.uuid);
    }),
  );

  it("sends nothing from a development build", () => {
    assert.isFalse(sendsToPatchy("dev"));
    assert.isTrue(sendsToPatchy("stable"));
  });
});
