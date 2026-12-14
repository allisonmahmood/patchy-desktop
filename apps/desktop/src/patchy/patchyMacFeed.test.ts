// oxlint-disable effecttsgo/node-builtin-import -- Use disposable on-disk fixtures to exercise the real cache and gh subprocess.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@patchy-desktop/shared/HostProcess";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  downloadMacRelease,
  latestMacRelease,
  MacReleaseAccessError,
  type MacRelease,
} from "./patchyMacFeed.ts";

const bytes = "mac-disk-image";
const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const arm = {
  id: 17,
  name: "Patchy-arm64.dmg",
  state: "uploaded",
  size: bytes.length,
  digest: `sha256:${digest}`,
};
const intel = { ...arm, id: 18, name: "Patchy-x64.dmg" };
const metadata = { tag_name: "v0.2.10", draft: false, prerelease: false, assets: [intel, arm] };
const release: MacRelease = {
  id: arm.id,
  version: "0.2.10",
  arch: "arm64",
  size: arm.size,
  digest,
  private: false,
};
const signal = new AbortController().signal;
const api = "https://api.github.com/repos/allisonmahmood/patchy-desktop/releases";
const tmp = () => NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "patchy-mac-feed-"));

function responses(...items: Response[]) {
  const request = vi.fn<typeof fetch>();
  for (const item of items) request.mockResolvedValueOnce(item);
  vi.stubGlobal("fetch", request);
  return request;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Mac release discovery", () => {
  it("chooses the exact uploaded asset for each Mac and compares versions numerically", async () => {
    const fetch = responses(Response.json(metadata), Response.json(metadata));
    expect(await latestMacRelease("0.2.9", "arm64", signal)).toEqual(release);
    expect(await latestMacRelease("0.2.9", "x64", signal)).toEqual({
      ...release,
      arch: "x64",
      id: intel.id,
    });
    expect(fetch).toHaveBeenCalledWith(
      `${api}/latest`,
      expect.objectContaining({ redirect: "manual", credentials: "omit" }),
    );
  });

  it("does not mistake GitHub rate limits for a missing login", async () => {
    responses(new Response(null, { status: 429 }));
    await expect(latestMacRelease("0.2.9", "arm64", signal)).rejects.toThrow(
      "fetch the Patchy release",
    );
  });

  it.each([
    { tag_name: "v0.2.8" },
    { tag_name: "v0.2.9" },
    { tag_name: "v0.2.10-beta.1" },
    { draft: true },
    { prerelease: true },
  ])("skips non-upgrades and unstable releases %j", async (changes) => {
    responses(Response.json({ ...metadata, ...changes }));
    expect(await latestMacRelease("0.2.9", "arm64", signal)).toBeNull();
  });

  it.each(
    [
      [intel],
      [arm, arm],
      [{ ...arm, state: "starter" }],
      [{ ...arm, size: 2 ** 31 }],
      [{ ...arm, digest: null }],
      [{ ...arm, digest: "sha256:abc" }],
    ].map((assets) => ({ assets })),
  )("rejects unverified installers %#", async ({ assets }) => {
    responses(Response.json({ ...metadata, assets }));
    await expect(latestMacRelease("0.2.9", "arm64", signal)).rejects.toThrow(
      "No verifiable installer",
    );
  });

  it("bounds the size of release metadata", async () => {
    responses(new Response("x".repeat(1024 * 1024 + 1)));
    await expect(latestMacRelease("0.2.9", "arm64", signal)).rejects.toThrow("too large");
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("Mac installer downloads", () => {
  it("downloads by GitHub asset ID, reuses only a verified cache and reports completion after validation", async () => {
    using dir = tmp();
    const progress = vi.fn();
    const location = "https://release-assets.githubusercontent.com/download";
    const fetch = responses(
      new Response(null, { status: 302, headers: { location } }),
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from(bytes.slice(0, 7)));
            controller.enqueue(Buffer.from(bytes.slice(7)));
            controller.close();
          },
        }),
      ),
      new Response(bytes),
    );
    const file = await downloadMacRelease(release, dir.path, progress, signal);
    expect(NodeFS.readFileSync(file, "utf8")).toEqual(bytes);
    expect(progress.mock.calls).toEqual([[50], [100]]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${api}/assets/17`, location]);
    expect(await downloadMacRelease(release, dir.path, progress, signal)).toEqual(file);
    expect(fetch).toHaveBeenCalledTimes(2);
    NodeFS.writeFileSync(file, "x".repeat(bytes.length));
    expect(await downloadMacRelease(release, dir.path, progress, signal)).toEqual(file);
    expect(NodeFS.readFileSync(file, "utf8")).toEqual(bytes);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([bytes.slice(1), bytes + "!", "x".repeat(bytes.length)])(
    "won’t replace the prior installer with truncated, oversized or corrupt bytes %#",
    async (body) => {
      using dir = tmp();
      const file = NodePath.join(dir.path, "pending.dmg");
      NodeFS.writeFileSync(file, "old");
      responses(new Response(body));
      const progress = vi.fn();
      await expect(downloadMacRelease(release, dir.path, progress, signal)).rejects.toThrow(
        "installer",
      );
      expect(progress).not.toHaveBeenCalledWith(100);
      expect(NodeFS.readdirSync(dir.path)).toEqual(["pending.dmg"]);
      expect(NodeFS.readFileSync(file, "utf8")).toBe("old");
    },
  );

  it("discards an interrupted download", async () => {
    using dir = tmp();
    const controller = new AbortController();
    responses(new Response(bytes.slice(0, 7)));
    await expect(
      downloadMacRelease(release, dir.path, () => controller.abort(), controller.signal),
    ).rejects.toThrow(/abort/i);
    expect(NodeFS.readdirSync(dir.path)).toEqual([]);
  });

  it("rejects a redirect outside GitHub", async () => {
    using dir = tmp();
    const fetch = responses(
      new Response(null, {
        status: 302,
        headers: { location: "https://objects.githubusercontent.com.example.org/file" },
      }),
    );
    await expect(downloadMacRelease(release, dir.path, vi.fn(), signal)).rejects.toThrow(
      "Invalid GitHub download address",
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(NodeFS.readdirSync(dir.path)).toEqual([]);
  });

  it("does not read through a symlink, even if its contents match", async () => {
    using dir = tmp();
    const fetch = responses();
    const real = NodePath.join(dir.path, "elsewhere");
    NodeFS.writeFileSync(real, bytes);
    NodeFS.symlinkSync(real, NodePath.join(dir.path, "pending.dmg"));
    await expect(downloadMacRelease(release, dir.path, vi.fn(), signal)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    expect(NodeFS.readFileSync(real, "utf8")).toBe(bytes);
  });

  it("uses the user's gh login for a private repo and treats a failing CLI as an access error even after valid output", async () => {
    using dir = tmp();
    vi.stubEnv("PATH", dir.path);
    vi.stubEnv("HOME", dir.path);
    const gh = NodePath.join(dir.path, "gh");
    const script = `#!/bin/sh
case "$*" in
  'api --hostname github.com -H Accept: application/vnd.github+json repos/allisonmahmood/patchy-desktop/releases/latest') printf '%s' '${JSON.stringify(metadata)}' ;;
  'api --hostname github.com -H Accept: application/octet-stream repos/allisonmahmood/patchy-desktop/releases/assets/17') printf '%s' '${bytes}' ;;
  *) exit 1 ;;
esac
`;
    NodeFS.writeFileSync(gh, script, { mode: 0o700 });
    const fetch = responses(
      new Response(null, { status: 404 }),
      new Response(null, { status: 404 }),
    );
    const found = await latestMacRelease("0.2.9", "arm64", signal);
    expect(found).toEqual({ ...release, private: true });
    const installer = await downloadMacRelease(
      { ...release, private: true },
      dir.path,
      vi.fn(),
      signal,
    );
    expect(NodeFS.readFileSync(installer, "utf8")).toBe(bytes);
    expect(fetch).toHaveBeenCalledTimes(1);
    NodeFS.appendFileSync(gh, "echo 'private details' >&2\nexit 1\n");
    await expect(latestMacRelease("0.2.9", "arm64", signal)).rejects.toThrow(
      new MacReleaseAccessError(),
    );
  });
});
