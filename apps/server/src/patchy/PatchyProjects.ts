// Patchy prototype: at startup, every folder in the projects folder is listed as a project, so the
// patches someone already has on this machine show up beside the ones made with New patch.
import { CommandId, ProjectId } from "@patchy-desktop/contracts/baseSchemas";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProjectService from "../project/ProjectService.ts";
import { patchyProjectsFolder, readPatchyConnection } from "./PatchyConnection.ts";

/** "deal-analytics" reads as "Deal Analytics". */
export const readablePatchName = (slug: string) =>
  slug
    .split(/[-_\s]+/)
    .filter((word) => word.length > 0)
    .map((word) => word[0]!.toUpperCase() + word.slice(1))
    .join(" ");

export const listPatchyProjectFolders = Effect.gen(function* () {
  if (readPatchyConnection() === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const random = yield* SecureRandom.SecureRandom;
  const root = patchyProjectsFolder();
  // The folder a no-project chat makes new patches in must exist for `patchy init <folder>`.
  yield* fileSystem.makeDirectory(root, { recursive: true });
  for (const name of yield* fileSystem.readDirectory(root)) {
    if (name.startsWith(".")) continue;
    const workspaceRoot = path.join(root, name);
    const info = yield* fileSystem.stat(workspaceRoot);
    if (info.type !== "Directory") continue;
    const id = yield* random.uuidV4();
    yield* projects.bootstrap({
      commandId: CommandId.make(`patchy-project:${id}`),
      projectId: ProjectId.make(id),
      title: readablePatchName(name),
      workspaceRoot,
    });
  }
}).pipe(Effect.catchCause((cause) => Effect.logWarning("Patchy projects were not listed", cause)));
