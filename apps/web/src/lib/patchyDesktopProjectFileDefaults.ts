import {
  PATCHY_DESKTOP_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type PatchyDesktopProjectFile,
} from "@patchy-desktop/contracts";
import { parsePatchyDesktopProjectFile } from "@patchy-desktop/shared/patchyDesktopProjectFile";
import { executeAtomQuery } from "@patchy-desktop/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

function toPatchyDesktopProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  result: ProjectReadFileResult | null,
): PatchyDesktopProjectFile | null {
  const data = resolveProjectFileQueryData(
    environmentId,
    workspaceRoot,
    PATCHY_DESKTOP_PROJECT_FILE_NAME,
    result,
  );
  if (data === null || data.exists === false || data.truncated) return null;
  return parsePatchyDesktopProjectFile(data.contents);
}

export async function readPatchyDesktopProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<PatchyDesktopProjectFile | null> {
  const result = await executeAtomQuery(
    appAtomRegistry,
    getProjectFileQueryAtom(environmentId, workspaceRoot, PATCHY_DESKTOP_PROJECT_FILE_NAME),
    { reportDefect: false, reportFailure: false, signal },
  );
  return toPatchyDesktopProjectFile(
    environmentId,
    workspaceRoot,
    result._tag === "Success" ? result.value : null,
  );
}

/** The project's patchy-desktop.json from an earlier read, or `undefined` when none has loaded yet. */
export function peekPatchyDesktopProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): PatchyDesktopProjectFile | null | undefined {
  const result = appAtomRegistry.get(
    getProjectFileQueryAtom(environmentId, workspaceRoot, PATCHY_DESKTOP_PROJECT_FILE_NAME),
  );
  return AsyncResult.isSuccess(result)
    ? toPatchyDesktopProjectFile(environmentId, workspaceRoot, result.value)
    : undefined;
}
