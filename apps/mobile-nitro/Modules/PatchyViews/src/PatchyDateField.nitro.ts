import { Android, iOS } from "nitro-core";
import type { View } from "nitro-ui-renderer/hybrids";

export * from "#nitro/PatchyDateField";

/**
 * The system's compact day or time field. Its value is what a clock on the wall shows, in no time
 * zone: a schedule's times are its computer's, which may be in another zone than this device.
 */
@iOS({ language: "swift", implementation: { className: "HybridPatchyDateField" } })
@Android({ language: "kotlin", implementation: { className: "HybridPatchyDateField" } })
export declare class PatchyDateField extends View {
  public constructor();
  /** `date` or `time`. */
  mode: string;
  /** `YYYY-MM-DDTHH:MM`. A day field keeps the time it was given, and a time field the day. */
  value: string;
  dark: boolean;
  /** The app's own language and hour style, which may differ from the device's. */
  locale: string;
  setOnChange(listener?: (value: string) => void): void;
}
