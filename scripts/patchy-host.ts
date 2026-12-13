#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Native release packaging runs synchronously outside the app.
// Run after patchy:dist on a native runner. The same server, web client and offline dependencies
// serve a headless host. A regular Node binary also runs the patchy CLI and works on Intel Macs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { cliArchiveFileName } from "@patchy-desktop/shared/cliRelease";
import { buildRemotePatchyDesktopRunnerScript } from "../packages/ssh/src/tunnel.ts";
import rootPackage from "../package.json" with { type: "json" };
import { releaseVersion } from "./patchy-dist.ts";

const launcher = `#!/bin/sh
set -eu
dir="$(CDPATH= cd -P "$(dirname "$0")" && pwd)"
export PATCHY_DESKTOP_CLI_PATH="$dir/patchy-desktop"
# Only server sessions need the bundled node and pnpm fallback. Setup commands see the caller's PATH.
case "\${1:-}" in
  serve|start|"") case ":$PATH:" in *":$dir:"*) ;; *) PATH="$PATH:$dir"; export PATH ;; esac ;;
esac
exec "$dir/node" "$dir/dist/bin.mjs" "$@"
`;

async function verifyArchive(archive: string, version: string, home: string) {
  const dir = NodePath.join(home, ".patchy-desktop", "runtime", "versions", version);
  NodeFS.mkdirSync(dir, { recursive: true });
  const env = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    PATCHY_DESKTOP_HOME: NodePath.join(home, ".patchy-desktop"),
    PATCHY_DESKTOP_INSTANCE: "none",
    PATCHY_DESKTOP_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    PATCHY_DESKTOP_TELEMETRY_ENABLED: "false",
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
  };
  const run = (command: string, args: string[]) =>
    NodeChildProcess.execFileSync(command, args, {
      cwd: home,
      encoding: "utf8",
      timeout: 60_000,
      env,
    }).trim();
  run("tar", ["-xzf", archive, "-C", dir, "--strip-components=1"]);
  for (const file of ["dist/client/index.html", "third-party-licenses/upstream-MIT-LICENSE.txt"]) {
    NodeFS.accessSync(NodePath.join(dir, file));
  }
  // Exercise the real CLI module graph and terminal binding in a disposable home.
  run(NodePath.join(dir, "node"), [
    "-e",
    "require(process.argv[1])",
    NodePath.join(dir, "node_modules/node-pty"),
  ]);
  run(NodePath.join(dir, "patchy-desktop"), ["install"]);
  const cli = NodePath.join(home, ".local/bin/patchy-desktop");
  const reported = run(cli, ["--version"]);
  if (reported !== `patchy-desktop v${version}`) {
    throw new Error(`Packaged host reported ${reported}, expected v${version}`);
  }
  // Start the installed runtime on loopback. Pair immediately, as after service install.
  // Discard all pairing output, including error output, on the build runner.
  const host = NodeChildProcess.spawn(cli, ["serve", "--host", "127.0.0.1"], {
    cwd: home,
    env,
    stdio: "ignore",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  const closed = new Promise<void>((resolve, reject) => {
    host.once("error", reject);
    host.once("close", () => resolve());
  });
  try {
    const pairing = NodeChildProcess.spawnSync(cli, ["pair"], {
      cwd: home,
      env,
      stdio: "ignore",
      timeout: 45_000,
    });
    if (pairing.status !== 0) throw new Error("Could not pair with the packaged host");
  } finally {
    host.kill();
    await closed;
  }
}

async function buildHostArchive(release: string, version: string) {
  // oxlint-disable-next-line patchy-desktop/no-global-process-runtime -- The runner supplies the pinned Node distribution.
  const target = `${NodeOS.platform()}-${NodeOS.arch()}`;
  if (target !== "linux-x64" && target !== "darwin-arm64" && target !== "darwin-x64") {
    throw new Error(`No Patchy installer stage for ${target}`);
  }
  if (process.versions.node !== rootPackage.engines.node) {
    throw new Error(`Build the host on ${target} using Node ${rootPackage.engines.node}`);
  }
  const stage = NodePath.join(release, `${target}-stage`);
  const name = cliArchiveFileName(releaseVersion(version), target);
  const stem = name.slice(0, -".tar.gz".length);
  using temp = NodeFS.mkdtempDisposableSync(NodePath.join(release, "check-host-"));
  const dir = NodePath.join(temp.path, stem);
  NodeFS.mkdirSync(dir);
  const node = NodeFS.realpathSync(process.execPath);
  const licenses = NodePath.join(dir, "third-party-licenses");
  NodeFS.cpSync(NodePath.join(stage, "third-party-licenses"), licenses, { recursive: true });
  NodeFS.copyFileSync(node, NodePath.join(dir, "node"));
  NodeFS.copyFileSync(
    NodePath.resolve(node, "../../LICENSE"),
    NodePath.join(licenses, "node-LICENSE"),
  );
  NodeFS.copyFileSync(NodePath.join(stage, "pnpm/pnpm"), NodePath.join(dir, "pnpm"));
  NodeFS.copyFileSync(
    NodePath.join(stage, "pnpm/LICENSE"),
    NodePath.join(licenses, "pnpm-LICENSE"),
  );
  NodeFS.writeFileSync(NodePath.join(dir, "patchy-desktop"), launcher, { mode: 0o755 });
  // Keep the stage's relative pnpm links intact across moves. Omit build paths and source maps.
  for (const source of ["apps/server/dist", "node_modules"]) {
    NodeFS.cpSync(NodePath.join(stage, source), NodePath.join(dir, NodePath.basename(source)), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (file) => {
        if (file.endsWith(".map") || file.endsWith(".d.cts")) return false;
        if (source !== "node_modules") return true;
        const name = NodePath.basename(file);
        if (
          [
            ".bin",
            ".modules.yaml",
            ".pnpm-workspace-state-v1.json",
            "test",
            "tests",
            "__tests__",
          ].includes(name) ||
          /\.(test|spec)\.[cm]?[jt]s$/.test(name)
        )
          return false;
        // The native Cursor SDK stays here. Desktop moves it outside the asar instead.
        if (
          file.includes("/node_modules/@anthropic-ai/claude-agent-sdk-") ||
          file.endsWith("/node-pty/build") ||
          file.endsWith("/node-pty/third_party/conpty")
        )
          return false;
        return !file.endsWith("/node-pty/prebuilds/" + name) || name === target;
      },
    });
  }
  const archive = NodePath.join(temp.path, name);
  NodeChildProcess.execFileSync("tar", ["-czf", archive, "-C", temp.path, stem], {
    env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
  });
  using home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "patchy host-"));
  await verifyArchive(archive, version, home.path);
  NodeFS.renameSync(archive, NodePath.join(release, name));
  NodeFS.writeFileSync(
    NodePath.join(release, "patchy-host.sh"),
    buildRemotePatchyDesktopRunnerScript({ archiveVersion: version }) + "\n",
  );
  console.log(`[patchy-host] Verified ${name} and created patchy-host.sh`);
}

if (import.meta.main) {
  const release = NodePath.resolve(import.meta.dirname, "../release");
  await buildHostArchive(release, process.env.PATCHY_RELEASE_VERSION ?? "");
}
