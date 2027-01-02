import { Android, iOS, type HybridObject } from "nitro-core";

export * from "#nitro/PatchySignIn";

/**
 * A connection's sign-in, approved on this device for a computer elsewhere. The page sends the
 * browser back to a loopback address, which means the device the browser is on: this one, so the app
 * listens there while the page is open. The computer keeps the secret that makes the answer usable.
 * One object is one sign-in.
 */
@iOS({ language: "swift", implementation: { className: "HybridPatchySignIn" } })
@Android({ language: "kotlin", implementation: { className: "HybridPatchySignIn" } })
export declare class PatchySignIn extends HybridObject {
  public constructor();
  /**
   * Shows `page` in the system's sign-in browser, over the app and with the browser's own sign-ins, until it
   * comes back to `redirectUri` with `state`. Resolves the address it came back to, or `undefined`
   * once the person closes it. Rejects when nothing can listen at that address.
   */
  open(page: string, redirectUri: string, state: string): Promise<string | undefined>;
  /** Closes the page, or keeps it from opening. {@linkcode open} then resolves `undefined`. */
  cancel(): void;
}
