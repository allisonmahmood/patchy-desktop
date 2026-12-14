// oxlint-disable effecttsgo/node-builtin-import -- Electron main streams a release from HTTPS or the user's gh into a private, no-follow cache.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { CLI_RELEASE_REPOSITORY } from "@patchy-desktop/shared/cliRelease";
import { compareSemverVersions } from "@patchy-desktop/shared/semver";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const releases = `repos/${CLI_RELEASE_REPOSITORY}/releases`;
const maxMetadataBytes = 1024 * 1024;
const maxDmgBytes = 1024 * 1024 * 1024;
const stable = /^(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})\.(?:0|[1-9]\d{0,14})$/;
const decodeRelease = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      tag_name: Schema.String,
      draft: Schema.Boolean,
      prerelease: Schema.Boolean,
      assets: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          id: Schema.Int.check(Schema.isGreaterThan(0)),
          state: Schema.String,
          size: Schema.Int,
          digest: Schema.optional(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
);

export interface MacRelease {
  readonly version: string;
  readonly digest: string;
  readonly size: number;
  readonly arch: "arm64" | "x64";
  readonly id: number;
  readonly private: boolean;
}

export class MacReleaseAccessError extends Schema.TaggedError<MacReleaseAccessError>()(
  "MacReleaseAccessError",
  {},
) {
  override get message(): string {
    return "Sign in to GitHub CLI with access to Patchy Desktop, or download the update from GitHub Releases.";
  }
}

// gh handles its own login, including redirects to storage. Never extract the token or
// relay stderr. Finder's PATH usually omits both Homebrew install locations.
async function* ghRequest(
  endpoint: string,
  accept: string,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const { PATH, HOME, GH_CONFIG_DIR, XDG_CONFIG_HOME } = process.env;
  const search = (PATH ?? "").split(":").filter(NodePath.isAbsolute);
  const child = NodeChildProcess.spawn(
    "gh",
    ["api", "--hostname", "github.com", "-H", `Accept: ${accept}`, endpoint],
    {
      signal,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "ignore"],
      env: {
        PATH: [...search, "/opt/homebrew/bin", "/usr/local/bin"].join(":"),
        HOME,
        GH_CONFIG_DIR,
        XDG_CONFIG_HOME,
        GH_PROMPT_DISABLED: "1",
        GH_NO_UPDATE_NOTIFIER: "1",
      },
    },
  );
  const exited = new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  try {
    yield* child.stdout;
    const success = await exited;
    signal.throwIfAborted();
    if (!success) throw new MacReleaseAccessError();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

async function* responseBytes(response: Response) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("Couldn’t fetch the Patchy release.");
  }
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel();
  }
}

function request(url: string, accept: string, signal: AbortSignal) {
  // oxlint-disable-next-line effecttsgo/global-fetch -- The native updater needs manual redirects and a bounded stream under one AbortSignal.
  return fetch(url, {
    signal,
    credentials: "omit",
    redirect: "manual",
    headers: { Accept: accept, "User-Agent": "Patchy-Desktop" },
  }).catch(() => {
    signal.throwIfAborted();
    // A redirect URL may contain a time-limited signature. Keep it out of logs.
    throw new Error("Couldn’t reach GitHub for the Patchy release.");
  });
}

export async function latestMacRelease(
  current: string,
  arch: MacRelease["arch"],
  signal: AbortSignal,
): Promise<MacRelease | null> {
  if (!stable.test(current)) return null;
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  const endpoint = `${releases}/latest`;
  const accept = "application/vnd.github+json";
  const response = await request(`https://api.github.com/${endpoint}`, accept, deadline);
  const viaGh = response.status === 401 || response.status === 404;
  if (viaGh) await response.body?.cancel();
  const source = viaGh ? ghRequest(endpoint, accept, deadline) : responseBytes(response);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of source) {
    length += chunk.byteLength;
    if (length > maxMetadataBytes) throw new Error("The release description is too large.");
    chunks.push(chunk);
  }
  const decoded = decodeRelease(Buffer.concat(chunks).toString("utf8"));
  if (Option.isNone(decoded)) throw new Error("Invalid GitHub release.");
  const { tag_name: tag, draft, prerelease, assets } = decoded.value;
  const version = tag.slice(1);
  if (
    draft ||
    prerelease ||
    !tag.startsWith("v") ||
    !stable.test(version) ||
    compareSemverVersions(version, current) <= 0
  )
    return null;
  const [asset, duplicate] = assets.filter((item) => item.name === `Patchy-${arch}.dmg`);
  const digest = /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest ?? "")?.[1];
  if (
    !asset ||
    duplicate ||
    !digest ||
    asset.state !== "uploaded" ||
    asset.size <= 0 ||
    asset.size > maxDmgBytes
  ) {
    throw new Error("No verifiable installer for this Mac in the release.");
  }
  return {
    version,
    arch,
    id: asset.id,
    size: asset.size,
    digest: digest.toLowerCase(),
    private: viaGh,
  };
}

async function* downloadBytes(release: MacRelease, signal: AbortSignal) {
  const endpoint = `${releases}/assets/${release.id}`;
  const accept = "application/octet-stream";
  if (release.private) return yield* ghRequest(endpoint, accept, signal);
  let response = await request(`https://api.github.com/${endpoint}`, accept, signal);
  if (response.status === 302) {
    await response.body?.cancel();
    const url = URL.parse(response.headers.get("location") ?? "");
    if (
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !["release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(url.host)
    ) {
      throw new Error("Invalid GitHub download address.");
    }
    response = await request(url.href, accept, signal);
  }
  yield* responseBytes(response);
}

async function cached(path: string, release: MacRelease, signal: AbortSignal) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = NodeFSP.constants;
  await using file = await NodeFSP.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (!file) return false;
  const stat = await file.stat();
  if (!stat.isFile()) throw new Error("Invalid update cache.");
  if (stat.size !== release.size) return false;
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of file.createReadStream({ signal, end: release.size, autoClose: false }))
    hash.update(chunk);
  return hash.digest("hex") === release.digest;
}

async function writeVerified(
  file: NodeFSP.FileHandle,
  release: MacRelease,
  progress: (percent: number) => void,
  deadline: AbortSignal,
) {
  await using writer = file;
  const hash = NodeCrypto.createHash("sha256");
  let bytes = 0;
  let percent = 0;
  for await (const chunk of downloadBytes(release, deadline)) {
    bytes += chunk.byteLength;
    if (bytes > release.size) throw new Error("The installer exceeds its published size.");
    hash.update(chunk);
    await writer.writeFile(chunk);
    const next = Math.floor((bytes * 100) / release.size);
    if (next > percent && next < 100) {
      percent = next;
      progress(percent);
    }
  }
  deadline.throwIfAborted();
  if (bytes !== release.size || hash.digest("hex") !== release.digest)
    throw new Error("The downloaded installer doesn’t match the release.");
}

/** Cache one verified installer. An interrupted or corrupt download never replaces it. */
export async function downloadMacRelease(
  release: MacRelease,
  cacheDir: string,
  progress: (percent: number) => void,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(45 * 60_000)]);
  await NodeFSP.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  if (!(await NodeFSP.lstat(cacheDir)).isDirectory()) throw new Error("Invalid update cache.");
  const target = NodePath.join(cacheDir, "pending.dmg");
  if (await cached(target, release, deadline)) {
    progress(100);
    return target;
  }
  const temp = NodePath.join(cacheDir, `${NodeCrypto.randomUUID()}.part`);
  const file = await NodeFSP.open(temp, "wx", 0o600);
  try {
    await writeVerified(file, release, progress, deadline);
    await NodeFSP.rename(temp, target);
  } catch (error) {
    await NodeFSP.rm(temp, { force: true });
    throw error;
  }
  progress(100);
  return target;
}
