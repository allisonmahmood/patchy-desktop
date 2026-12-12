// Patchy prototype: the key the server seals Patchy's stored sign-in with, kept in the operating
// system's encrypted storage through Electron's safeStorage (the Keychain on macOS, DPAPI on Windows,
// the Secret Service or KWallet on Linux). It goes to the server in its bootstrap, over the bootstrap
// file descriptor, never the environment. Hook: DesktopBackendConfiguration.ts spreads it into the
// primary backend's bootstrap.
//
// Fallback: without an OS store (Electron reports encryption unavailable, or Linux has only its
// plain-text backend) there is no key, and the server keeps the pair as a permission-protected file
// in its secret store (0600 in a 0700 folder). A key that can no longer be read is replaced, which
// leaves the old sealed pair unreadable: the person signs in again.
// oxlint-disable effecttsgo/node-builtin-import -- read once, synchronously, while the backend's bootstrap is built
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Electron from "electron";

const KEY_FILE = "patchy-credential-key.bin";

/** `{ patchyCredentialKey }` for the bootstrap, or nothing when the OS has no encrypted store. */
export function patchyCredentialKey(): { readonly patchyCredentialKey?: string } {
  try {
    const storage = Electron.safeStorage;
    if (!storage.isEncryptionAvailable()) return {};
    // Linux's plain-text backend is no protection; the call exists only on Linux.
    let backend: string | undefined;
    try {
      backend = storage.getSelectedStorageBackend();
    } catch {
      backend = undefined;
    }
    if (backend === "basic_text") return {};
    const file = NodePath.join(Electron.app.getPath("userData"), KEY_FILE);
    let key: Buffer | undefined;
    try {
      key = Buffer.from(storage.decryptString(NodeFS.readFileSync(file)), "base64");
    } catch {
      key = undefined;
    }
    if (key === undefined || key.length !== 32) {
      key = NodeCrypto.randomBytes(32);
      NodeFS.writeFileSync(file, storage.encryptString(key.toString("base64")), { mode: 0o600 });
    }
    return { patchyCredentialKey: key.toString("base64") };
  } catch {
    return {};
  }
}
