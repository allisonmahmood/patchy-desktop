import { readProjectConfiguration } from "../patchy/projectConfiguration.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  PATCHY_DESKTOP_PROJECT_FILE_NAME,
  type PatchyDesktopProjectFile,
} from "@patchy-desktop/contracts/patchyDesktopProjectFile";
import { PatchyDesktopProjectFileFromJson } from "@patchy-desktop/shared/patchyDesktopProjectFile";

const decodePatchyDesktopProjectFileJson = Schema.decodeEffect(PatchyDesktopProjectFileFromJson);

export class PatchyDesktopProjectFileLoadError extends Schema.TaggedError<PatchyDesktopProjectFileLoadError>()(
  "PatchyDesktopProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} the project configuration at ${this.filePath}.`;
  }
}

export class PatchyDesktopProjectFileLoader extends Context.Service<
  PatchyDesktopProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (
      workspaceRoot: string,
    ) => Effect.Effect<Option.Option<PatchyDesktopProjectFile>>;
  }
>()("patchy-desktop/project/PatchyDesktopProjectFileLoader") {}

const logPatchyDesktopProjectFileLoadError = (error: PatchyDesktopProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: PatchyDesktopProjectFileLoader["Service"]["load"] = Effect.fn(
    "PatchyDesktopProjectFileLoader.load",
  )(function* (workspaceRoot) {
    const raw = yield* readProjectConfiguration(fileSystem, (name) =>
      path.join(workspaceRoot, name),
    ).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : logPatchyDesktopProjectFileLoadError(
                new PatchyDesktopProjectFileLoadError({
                  operation: "read",
                  workspaceRoot,
                  filePath:
                    ("pathOrDescriptor" in error.reason &&
                      error.reason.pathOrDescriptor?.toString()) ||
                    path.join(workspaceRoot, PATCHY_DESKTOP_PROJECT_FILE_NAME),
                  cause: error,
                }),
              ).pipe(Effect.as(null)),
      }),
    );
    if (raw === null) {
      return Option.none<PatchyDesktopProjectFile>();
    }
    return yield* decodePatchyDesktopProjectFileJson(raw.contents).pipe(
      Effect.asSome,
      Effect.catchTags({
        SchemaError: (error) =>
          logPatchyDesktopProjectFileLoadError(
            new PatchyDesktopProjectFileLoadError({
              operation: "decode",
              workspaceRoot,
              filePath: raw.filePath,
              cause: error,
            }),
          ).pipe(Effect.as(Option.none<PatchyDesktopProjectFile>())),
      }),
    );
  });

  return PatchyDesktopProjectFileLoader.of({ load });
});

export const layer = Layer.effect(PatchyDesktopProjectFileLoader, make);
