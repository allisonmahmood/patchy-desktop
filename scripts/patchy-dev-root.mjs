import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Scratch chats and uninitialised patch folders must not inherit the checkout's Git repository.
const checkout = NodePath.dirname(import.meta.dirname);
const id = NodeCrypto.hash("sha256", checkout).slice(0, 16);
export const devRoot = NodePath.join(NodeOS.homedir(), ".local/share/patchy-desktop-dev", id);

if (import.meta.main) console.log(devRoot);
