import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(
  patchyDesktopHome: Option.Option<string>,
): Option.Option<string> {
  if (Option.isNone(patchyDesktopHome)) {
    return Option.none();
  }
  const trimmed = patchyDesktopHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly patchyDesktopHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.patchyDesktopHome), () =>
    input.joinPath(input.homeDirectory, ".patchy-desktop"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly patchyDesktopHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.patchyDesktopHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
