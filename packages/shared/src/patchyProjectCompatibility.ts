import { PATCHY_DESKTOP_PROJECT_FILE_NAME } from "@patchy-desktop/contracts/patchyDesktopProjectFile";

export const projectConfigurationFile = {
  relativePath: PATCHY_DESKTOP_PROJECT_FILE_NAME,
  allowMissing: true,
  projectConfigFallback: true,
} as const;

// Existing projects keep their checked-in setup, without copying files or rewriting shell commands.
export const COMPAT_PROJECT_FILE_NAME = "t3.json";

export const compatScriptKeys = {
  projectRoot: "T3CODE_PROJECT_ROOT",
  worktreePath: "T3CODE_WORKTREE_PATH",
} as const;

// Worktree layout and ordinary project scripts have different variable names.
export const compatLayoutKeys = {
  projectRoot: "T3_PROJECT_ROOT",
  root: "T3_WORKTREE_ROOT",
  projectPath: "T3_WORKTREE_PROJECT_PATH",
  branch: "T3_WORKTREE_BRANCH",
  base: "T3_WORKTREE_BASE",
  repositories: "T3_WORKTREE_REPOSITORIES",
} as const;
