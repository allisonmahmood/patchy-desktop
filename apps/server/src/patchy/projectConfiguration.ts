import { PATCHY_DESKTOP_PROJECT_FILE_NAME } from "@patchy-desktop/contracts/patchyDesktopProjectFile";
import { COMPAT_PROJECT_FILE_NAME } from "@patchy-desktop/shared/patchyProjectCompatibility";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";

// Only absence permits fallback. A broken link, invalid file or read error must never cause
// commands from a different file to run. Skip non-files, in particular FIFOs without writers.
export const readProjectConfiguration = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  pathFor: (fileName: string) => string,
) {
  const preferred = pathFor(PATCHY_DESKTOP_PROJECT_FILE_NAME);
  const primary = yield* fs.lstat(preferred).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
  );
  const filePath = primary === null ? pathFor(COMPAT_PROJECT_FILE_NAME) : preferred;
  const info =
    primary === null || primary.type === "SymbolicLink" ? yield* fs.stat(filePath) : primary;
  if (info.type !== "File") return null;
  return { filePath, contents: yield* fs.readFileString(filePath) };
});

// A worktree may be sparse or not yet exist. Select the file at the requested ref, then
// read that exact blob. Missing configurations cost a single git invocation.
export const readGitProjectConfiguration = Effect.fnUntraced(function* <E>(
  ref: string,
  git: (args: readonly string[]) => Effect.Effect<
    {
      readonly exitCode: number;
      readonly stdout: string;
      readonly stdoutTruncated: boolean;
    },
    E
  >,
) {
  const names = [PATCHY_DESKTOP_PROJECT_FILE_NAME, COMPAT_PROJECT_FILE_NAME];
  const tree = yield* git([
    "ls-tree",
    "-z",
    "--full-tree",
    "--end-of-options",
    ref,
    "--",
    ...names,
  ]);
  if (tree.exitCode !== 0 || tree.stdoutTruncated) return null;
  const entries = tree.stdout.split("\0");
  for (const fileName of names) {
    const entry = entries.find((line) => line.endsWith(`\t${fileName}`));
    if (entry === undefined) continue;
    const oid = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
    if (oid === undefined) return null;
    const blob = yield* git(["cat-file", "blob", oid]);
    return blob.exitCode === 0 && !blob.stdoutTruncated
      ? { fileName, contents: blob.stdout }
      : null;
  }
  return null;
});
