// Patchy prototype: base settings Patchy changes once per home, only where the home still has the
// base's default, marked in assistants.sqlite so a person's later choice is never overridden:
// Recent's window is a day (the base's is a week), and new chats and assistants start in Auto (the
// base's is full access; an agent without Auto gets the base's own `providerRuntimeMode`).
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as Settings,
} from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ServerSettings from "../serverSettings.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";

/** A day, in the base's unit. */
export const RECENT_WINDOW_DAYS = 1;

/** Sets `key` to `value` unless this home was marked before. Safe to run again. */
const setOnce = Effect.fn("PatchyHomeDefaults.setOnce")(function* <
  K extends "sidebarAutoSettleAfterDays" | "defaultRuntimeMode",
>(mark: string, key: K, value: Settings[K]) {
  const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
  const settings = yield* ServerSettings.ServerSettingsService;
  const marked = yield* sql`SELECT 1 FROM applied_defaults WHERE name = ${mark}`;
  if (marked.length > 0) return;
  // A crash after the change and before the mark leaves our value, which isn't the default: kept.
  if ((yield* settings.getSettings)[key] === DEFAULT_SERVER_SETTINGS[key]) {
    yield* settings.updateSettings({ [key]: value });
  }
  const appliedAt = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT INTO applied_defaults (name, applied_at) VALUES (${mark}, ${appliedAt})`;
});

export const setRecentWindowOnce = () =>
  setOnce("recent_window", "sidebarAutoSettleAfterDays", RECENT_WINDOW_DAYS);

export const setAutoModeOnce = () => setOnce("runtime_mode_auto", "defaultRuntimeMode", "auto");
