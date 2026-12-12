// Patchy prototype: the browser a link opens in. Normally the system's own opener; a test run names a
// command in PATCHY_DESKTOP_BROWSER (an absolute path), given the link as its one argument, so Sign
// in to Patchy, and every other link the app opens outside itself, reaches a browser the run drives
// and never the desktop's. Hook: electron/ElectronShell.ts's openExternal.
// oxlint-disable effecttsgo/node-builtin-import -- one detached child per link, from Electron's main process
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/** The run's own browser command, when one is set as an absolute path; otherwise none. */
export function patchyBrowserCommand(
  value = process.env.PATCHY_DESKTOP_BROWSER,
): string | undefined {
  const command = value?.trim();
  return command && NodePath.isAbsolute(command) ? command : undefined;
}

/**
 * Opens `url` with the run's browser command, settling once it started (rejected if it couldn't).
 * Undefined when none is set, so the system's opener is used.
 */
export function openInPatchyBrowser(url: string): Promise<void> | undefined {
  const command = patchyBrowserCommand();
  if (command === undefined) return undefined;
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [url], { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
