// Where usage data and approved feedback go: Patchy's own PostHog project.
//
// The base app batches events for a collector that speaks its own format. A release has no such
// collector, so AnalyticsService.ts hands each batch here instead. What is collected, the levels in
// Settings and the retries stay the base's. A collector named by PATCHY_DESKTOP_TELEMETRY_HOST
// still gets the base's format.
import type { ReleaseChannel } from "@patchy-desktop/shared/releaseResource";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const POSTHOG_BATCH_URL = "https://us.i.posthog.com/batch/";
/** PostHog's public project key. It can only add events, so it ships in the app. */
const POSTHOG_PROJECT_KEY = "phc_pWRn9Cf6wVTWBvzMdoNYziav8F23ZxXT8B4NmHh7Eu5E";

export interface IngestBatch {
  readonly tier: "minimal" | "full";
  /** Null for a batch that must not be linked to an install, such as feedback. */
  readonly installId: string | null;
  readonly context: Readonly<Record<string, string>>;
  readonly events: ReadonlyArray<{
    readonly uuid: string;
    readonly event: string;
    readonly timestamp: string;
    readonly properties: Readonly<Record<string, unknown>>;
  }>;
}

/** Development builds and tests send nothing. Only `patchy-dist` builds a release channel. */
export const sendsToPatchy = (channel: ReleaseChannel) => channel !== "dev";

/** One PostHog request for a batch. It creates no person profile and looks up no location. */
export const patchyIngestRequest = (batch: IngestBatch) =>
  HttpClientRequest.post(POSTHOG_BATCH_URL).pipe(
    HttpClientRequest.bodyJson({
      api_key: POSTHOG_PROJECT_KEY,
      batch: batch.events.map((event) => ({
        uuid: event.uuid,
        // Desktop's events share a project with Cloud's, so their names say which they are.
        event: `desktop.${event.event}`,
        // PostHog needs an id. An unlinked event is its own.
        distinct_id: batch.installId ?? event.uuid,
        timestamp: event.timestamp,
        properties: {
          ...batch.context,
          ...event.properties,
          telemetryTier: batch.tier,
          $process_person_profile: false,
          $geoip_disable: true,
        },
      })),
    }),
  );
