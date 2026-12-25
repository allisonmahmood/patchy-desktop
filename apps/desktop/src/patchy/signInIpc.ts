// Patchy: the window's two calls for catching a connection's sign-in (signInCallback.ts).
// Hooks: ipc/{channels,DesktopIpcHandlers}.ts and preload.ts.
import { DesktopSignInAnswer, DesktopSignInRequest } from "@patchy-desktop/contracts/patchy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as ElectronShell from "../electron/ElectronShell.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import { attemptFor, cancelAttempt } from "./signInCallback.ts";

class SignInCallbackError extends Schema.TaggedError<SignInCallbackError>()(
  "SignInCallbackError",
  {},
) {
  override get message() {
    return "Couldn't catch this sign-in on this computer.";
  }
}

export const receiveSignInCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RECEIVE_SIGN_IN_CALLBACK_CHANNEL,
  payload: DesktopSignInRequest,
  result: DesktopSignInAnswer,
  handler: Effect.fn("desktop.patchy.signIn.receive")(function* (request, event) {
    const shell = yield* ElectronShell.ElectronShell;
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    if (renderer === undefined) return yield* new SignInCallbackError();
    return yield* Effect.tryPromise({
      try: () => attemptFor(renderer, request, (page) => runPromise(shell.openExternal(page))),
      catch: () => new SignInCallbackError(),
    });
  }),
});

export const cancelSignInCallback = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CANCEL_SIGN_IN_CALLBACK_CHANNEL,
  payload: DesktopSignInRequest.fields.attempt,
  result: Schema.Void,
  handler: (attempt, event) =>
    Effect.sync(() => {
      if (event !== undefined) cancelAttempt(event.sender, attempt);
    }),
});
