// Patchy prototype: Recent's window starts at a day on each home, where the base's default is a week.
// It is set once, through the base's settings, and marked in assistants.sqlite, so a person's later
// choice is never overridden, the base's own "reset to default" (a week) included. A home whose
// window already differs from the base's default keeps it.
import { DEFAULT_SERVER_SETTINGS } from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";

/** A day, in the base's unit. */
export const RECENT_WINDOW_DAYS = 1;
const MARK = "recent_window";

/** Sets Recent's window to a day unless this home has had it set by us before. Safe to run again. */
export const setRecentWindowOnce = Effect.fn("PatchyRecentWindow.setOnce")(function* () {
  const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
  const settings = yield* ServerSettings.ServerSettingsService;
  const marked = yield* sql`SELECT 1 FROM applied_defaults WHERE name = ${MARK}`;
  if (marked.length > 0) return;
  // A crash after the change and before the mark leaves a day, which isn't the default: kept.
  const current = (yield* settings.getSettings).sidebarAutoSettleAfterDays;
  if (current === DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays) {
    yield* settings.updateSettings({ sidebarAutoSettleAfterDays: RECENT_WINDOW_DAYS });
  }
  const appliedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO applied_defaults (name, applied_at) VALUES (${MARK}, ${appliedAt})`;
});
