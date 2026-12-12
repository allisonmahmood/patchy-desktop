import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { signedInConnection } from "./Patchy.testkit.ts";
import { setPatchyConnection } from "./PatchyConnection.ts";

/** The base app's folder service over a real project store, as its own test builds it. */
const folders = (baseDir: string) =>
  ManagedProjectFolders.layer.pipe(
    Layer.provideMerge(RuntimeLayer.layerProjectService),
    Layer.provideMerge(
      ProjectEnrichmentService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: () => Effect.succeed(null),
            }),
            Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
              invalidate: () => Effect.void,
              resolvePath: () => Effect.succeed(null),
            }),
          ),
        ),
      ),
    ),
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(
      GitWorkflow.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
        Layer.provide(Layer.mock(GitManager.GitManager)({})),
      ),
    ),
    Layer.provideMerge(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(ServerConfig.layerTest(baseDir, baseDir)),
  );

it.effect(
  "signed in after the app started, New patch makes an empty folder in the projects folder",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "patchy-new-patch-" });
      const projectsFolder = path.join(home, "Patchy");
      // The process's own environment, where the projects folder is read.
      const env = yield* HostProcess.Environment;
      const before = env.PATCHY_DESKTOP_PROJECTS;
      env.PATCHY_DESKTOP_PROJECTS = projectsFolder;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          setPatchyConnection(undefined, 0);
          if (before === undefined) delete env.PATCHY_DESKTOP_PROJECTS;
          else env.PATCHY_DESKTOP_PROJECTS = before;
        }),
      );
      setPatchyConnection(undefined, 0);

      yield* Effect.gen(function* () {
        // The service starts signed out; the first sign-in comes after.
        const service = yield* ManagedProjectFolders.ManagedProjectFolders;
        setPatchyConnection(signedInConnection, 1);
        assert.strictEqual(service.namedProjectsRoot, projectsFolder);

        const { workspaceRoot } = yield* service.createNamedProject({ name: "Lunch Poll" });

        assert.strictEqual(workspaceRoot, path.join(projectsFolder, "lunch-poll"));
        // Empty, for `patchy init`: no repository, README or icon.
        assert.deepStrictEqual(yield* fileSystem.readDirectory(workspaceRoot), []);
      }).pipe(Effect.provide(folders(path.join(home, "app"))));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
