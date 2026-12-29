import type { McpGatewayServerInput } from "@patchy-desktop/contracts/provider";
import { stableStringify } from "@patchy-desktop/shared/relaySigning";
import type * as Effect from "effect/Effect";
import type { McpGatewayUpstream } from "../mcp/McpGateway.ts";

export const NOT_SENT = "x-patchy-not-sent";
export const GRANT_PREFIX = "pd_connection_";
/** Set by Desktop on every tool a grant lists: may this app pass on the person's answers? */
export const ANSWERS = "patchy/answers";

/** Refreshes keep the same sign-in. A new authorization or a different destination doesn't. */
export function connectionBinding(
  hash: (text: string) => Effect.Effect<string>,
  connection: McpGatewayServerInput,
  target: McpGatewayUpstream,
  grant: string,
) {
  return hash(stableStringify([connection, target, grant]));
}
