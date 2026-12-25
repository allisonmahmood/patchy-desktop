// What the window asks the desktop app for when it signs a connection in: open its page, and catch the
// answer at the loopback address the page sends it to (apps/desktop/src/patchy/signInCallback.ts).
import * as Schema from "effect/Schema";

export const DesktopSignInRequest = Schema.Struct({
  /** Names this attempt, so cancelling one never ends another. */
  attempt: Schema.NonEmptyString.check(Schema.isMaxLength(64)),
  authorizationUrl: Schema.String.check(Schema.isMaxLength(16_384)),
});
export type DesktopSignInRequest = typeof DesktopSignInRequest.Type;

export const DesktopSignInAnswer = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("answered"), callbackUrl: Schema.String }),
  /** Another program on this computer has the address, as an agent finishing its own sign-in does. */
  Schema.Struct({ kind: Schema.Literal("taken") }),
  /** Cancelled, or out of time. */
  Schema.Struct({ kind: Schema.Literal("ended") }),
]);
export type DesktopSignInAnswer = typeof DesktopSignInAnswer.Type;
