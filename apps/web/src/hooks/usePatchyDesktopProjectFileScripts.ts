import type { EnvironmentId } from "@patchy-desktop/contracts/baseSchemas";
import {
  type PatchyDesktopProjectFile,
  type PatchyDesktopProjectFileScript,
} from "@patchy-desktop/contracts/patchyDesktopProjectFile";
import { projectConfigurationFile } from "@patchy-desktop/shared/patchyProjectCompatibility";
import { parsePatchyDesktopProjectFile } from "@patchy-desktop/shared/patchyDesktopProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<PatchyDesktopProjectFileScript> = [];

export interface PatchyDesktopProjectFileState {
  fileName: string;
  status: "loading" | "missing" | "invalid" | "valid";
  file: PatchyDesktopProjectFile | null;
  scripts: ReadonlyArray<PatchyDesktopProjectFileScript>;
  refresh: () => void;
}

export function usePatchyDesktopProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): PatchyDesktopProjectFileState {
  const query = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    projectConfigurationFile.relativePath,
    cwd !== null,
    undefined,
    "configuration",
  );
  const fileName = query.data?.relativePath ?? projectConfigurationFile.relativePath;
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  const isPending = query.isPending;
  const refresh = query.refresh;
  if (contents === null) {
    return {
      fileName,
      status: isPending ? "loading" : "missing",
      file: null,
      scripts: NO_SCRIPTS,
      refresh,
    } as const;
  }
  const file = parsePatchyDesktopProjectFile(contents);
  if (file === null) {
    return { fileName, status: "invalid", file: null, scripts: NO_SCRIPTS, refresh } as const;
  }
  return { fileName, status: "valid", file, scripts: file.scripts ?? NO_SCRIPTS, refresh } as const;
}
