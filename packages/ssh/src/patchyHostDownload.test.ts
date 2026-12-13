// oxlint-disable effecttsgo/node-builtin-import -- Exercise the real remote shell script against a disposable home and local release fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { buildRemotePatchyDesktopRunnerScript } from "./tunnel.ts";

const version = "0.2.18";
const archive = `patchy-desktop-${version}-darwin-x64.tar.gz`;
const repo = "github.com/allisonmahmood/patchy-desktop";

it.each(["public", "private", "mirror", "checksum", "version", "install", "missing", "no-access"])(
  "provisions a host from a release or refuses a bad install (%s)",
  (scenario) => {
    using temp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "patchy-host-"));
    const home = temp.path;
    const bin = NodePath.join(home, "bin");
    NodeFS.mkdirSync(bin);
    const script = (name: string, body: string) =>
      NodeFS.writeFileSync(NodePath.join(home, name), `#!/bin/sh\nset -eu\n${body}\n`, {
        mode: 0o755,
      });
    script("bin/uname", 'case "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac');
    script(
      "bin/curl",
      `
      while [ "$#" -gt 0 ]; do
        case "$1" in
          https://*) url=$1 ;;
          -o) shift; output=$1 ;;
        esac
        shift
      done
      echo "curl $url" >> "$HOME/downloads"
      [ "$SCENARIO" = public ] || exit 22
      cp "$HOME/\${url##*/}" "$output"
    `,
    );
    script(
      "bin/gh",
      `
      echo "gh $*" >> "$HOME/downloads"
      [ "$SCENARIO" != no-access ] || exit 1
      [ "$1 $2 $3 $4 $5 $6" = "release download v${version} --repo ${repo} --pattern" ]
      [ "$8" = --output ]
      cp "$HOME/$7" "$9"
    `,
    );
    NodeFS.mkdirSync(NodePath.join(home, "pkg"));
    script(
      "pkg/patchy-desktop",
      `
      case "$1" in
        --version) echo "patchy-desktop v${scenario === "version" ? "0.1.0" : version}" ;;
        *) echo "ran $*" ;;
      esac
    `,
    );
    NodeChildProcess.execFileSync("tar", ["-czf", archive, "pkg"], { cwd: home });
    const sha = NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(NodePath.join(home, archive)))
      .digest("hex");
    NodeFS.writeFileSync(
      NodePath.join(home, "SHA256SUMS"),
      `${scenario === "checksum" ? "0".repeat(64) : sha}  ${archive}\n`,
    );
    if (scenario === "install") {
      script(
        "bin/patchy-desktop",
        'if [ "$1" = --version ]; then echo "patchy-desktop v${version}"; else exit 9; fi',
      );
    }
    if (scenario === "missing")
      NodeFS.writeFileSync(NodePath.join(home, "SHA256SUMS"), "unrelated");
    const run = () =>
      NodeChildProcess.spawnSync(
        "/bin/sh",
        ["-s", "--", ...(scenario === "install" ? ["install"] : ["serve", "--lan"])],
        {
          input: buildRemotePatchyDesktopRunnerScript({
            archiveVersion: version,
            ...(scenario === "mirror" ? { releaseBaseUrl: "https://mirror.example.com" } : {}),
          }),
          encoding: "utf8",
          env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SCENARIO: scenario },
        },
      );
    const result = run();
    const downloads = () => NodeFS.readFileSync(NodePath.join(home, "downloads"), "utf8");
    const fetched = downloads();
    const sentinel = NodePath.join(
      home,
      ".patchy-desktop/runtime/versions",
      version,
      ".install-complete",
    );
    if (scenario === "install") {
      expect(result.stdout).toBe("ran install\n");
      expect(NodeFS.readFileSync(sentinel, "utf8").trim()).toBe(version);
    } else if (scenario === "private" || scenario === "public") {
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe("ran serve --lan\n");
      expect(NodeFS.readFileSync(sentinel, "utf8").trim()).toBe(version);
      expect(fetched).toContain(`https://${repo}/releases/download/v${version}/SHA256SUMS`);
      expect(fetched.includes("gh release download")).toBe(scenario === "private");
      expect(run().status).toBe(0);
      expect(downloads()).toBe(fetched);
    } else {
      expect(result.status).not.toBe(0);
      expect(NodeFS.existsSync(sentinel)).toBe(false);
      if (scenario === "missing") {
        expect(result.stderr).toContain("no host build for darwin-x64");
        expect(fetched).not.toContain(archive);
      }
      if (scenario === "no-access") expect(result.stderr).toContain("sign in with gh");
      if (scenario === "mirror") expect(fetched).not.toContain("gh ");
      if (scenario === "checksum") expect(result.stderr).toContain("Checksum mismatch");
      if (scenario === "version") expect(result.stderr).toContain("does not run");
    }
  },
);
