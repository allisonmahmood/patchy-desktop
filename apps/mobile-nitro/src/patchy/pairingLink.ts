import * as Atom from "effect/reactivity/Atom";

/** A pairing link that opened the app or was scanned: the connect screen asks about it. */
export const pairingLinkAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:patchy:pairing-link"),
);

/** Whether the connect screen shows over an app that already has a computer. */
export const connectOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:patchy:connect-open"),
);
