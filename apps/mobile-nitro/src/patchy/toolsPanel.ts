// What the person did to the tools panel: their pins, and whether the list is hidden. Kept on this
// device for each Patchy account, as the desktop keeps its own.
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import { patchyDesktopPlatform } from "../platform/native.ts";
import { appAtomRegistry } from "../state/registry.ts";

const FILE = "patchy-tools.json";
const ToolsPanel = Schema.Struct({
  pins: Schema.Array(Schema.String),
  hidden: Schema.Boolean,
});
type ToolsPanel = typeof ToolsPanel.Type;
const Saved = Schema.fromJsonString(Schema.Record(Schema.String, ToolsPanel));
const decode = Schema.decodeUnknownOption(Saved);
const encode = Schema.encodeSync(Saved);
const UNTOUCHED: ToolsPanel = { pins: [], hidden: false };

function readSaved(): typeof Saved.Type {
  try {
    return Option.getOrElse(decode(patchyDesktopPlatform().readCacheFileSync(FILE)), () => ({}));
  } catch {
    return {};
  }
}

const savedAtom = Atom.writable(readSaved, (context, saved: typeof Saved.Type) =>
  context.setSelf(saved),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:patchy:tools-panel"));

export const useToolsPanel = (account: string) =>
  useAtomValue(savedAtom, (saved) => saved[account] ?? UNTOUCHED);

let writes: Promise<void> = Promise.resolve();

export function saveToolsPanel(account: string, panel: ToolsPanel): void {
  const next = { ...appAtomRegistry.get(savedAtom), [account]: panel };
  appAtomRegistry.set(savedAtom, next);
  // In order, so an earlier change never lands on a later one.
  writes = writes
    .then(() => patchyDesktopPlatform().writeCacheFile(FILE, encode(next)))
    .catch(() => undefined);
}
