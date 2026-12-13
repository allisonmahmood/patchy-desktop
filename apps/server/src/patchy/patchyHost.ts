import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

// A host archive runs ordinary Node so Patchy's CLI and its child commands can use it too.
// Only recognize that particular layout. An inherited desktop shim or a system Node isn't a host.
export const hostLauncher = Effect.gen(function* () {
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const dir = path.dirname(node);
  const versions = path.dirname(dir);
  return path.basename(node) === "node" &&
    path.basename(versions) === "versions" &&
    path.basename(path.dirname(versions)) === "runtime" &&
    (yield* HostProcess.Arguments)[1] === path.join(dir, "dist/bin.mjs")
    ? path.join(dir, "patchy-desktop")
    : undefined;
});
