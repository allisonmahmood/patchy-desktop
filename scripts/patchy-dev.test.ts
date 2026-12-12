// oxlint-disable effecttsgo/node-builtin-import -- exercise the shell launcher in disposable repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

// oxlint-disable-next-line patchy-desktop/no-global-process-runtime -- this test launches a real Bash process on POSIX.
it.skipIf(process.platform === "win32")(
  "keeps New chat and new patches outside Git and separate across checkouts",
  () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-dev-"));
    try {
      const launch = (checkout: string, mode: string) => {
        const cwd = NodePath.join(temp, checkout, "desktop");
        const scripts = NodePath.join(cwd, "scripts");
        NodeFS.mkdirSync(scripts, { recursive: true });
        NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd });
        for (const file of ["patchy-dev.sh", "patchy-dev-root.mjs"]) {
          NodeFS.copyFileSync(
            NodePath.join(import.meta.dirname, file),
            NodePath.join(scripts, file),
          );
        }
        // Stop at the runner boundary, before opening a client.
        NodeFS.writeFileSync(
          NodePath.join(scripts, "dev-runner.ts"),
          "console.log(process.env.PATCHY_DESKTOP_HOME); console.log(process.env.PATCHY_DESKTOP_PROJECTS);",
        );
        const output = NodeChildProcess.execFileSync("bash", ["scripts/patchy-dev.sh", mode], {
          cwd,
          encoding: "utf8",
          stdio: "pipe",
          env: { HOME: temp, PATH: process.env.PATH },
        });
        const folders = output.trim().split("\n");
        expect(folders).toHaveLength(2);
        for (const folder of folders) {
          expect(NodeFS.statSync(folder).isDirectory()).toBe(true);
          expect(
            NodeChildProcess.spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder })
              .status,
          ).toBe(128);
        }
        return folders;
      };
      const first = launch("one", "desktop");
      expect(launch("one", "web")).toEqual(first);
      expect(new Set([...first, ...launch("two", "web")]).size).toBe(4);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  },
);
