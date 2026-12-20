import { relayToolsOff, type ThreadId } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { HttpServerResponse, type HttpServerRequest } from "effect/http";
import { hasLoopbackPeer } from "../auth/utils.ts";
import { McpGateway, type McpGatewayRoute, type McpGatewayUpstream } from "../mcp/McpGateway.ts";
import { gatewayStillAllows } from "../mcp/mcpGatewayPolicy.ts";
import { McpSessionRegistry } from "../mcp/McpSessionRegistry.ts";
import { McpSignInNotices } from "../mcp/McpSignInNotices.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { GRANT_PREFIX } from "./ConnectionBinding.ts";
import { ConnectionGrants } from "./ConnectionGrants.ts";
import { unknownResult } from "./PatchyApps.ts";
import type { ToolPolicy, relayMessage } from "./RelayTools.ts";

export const refuse = (status: number, error: string, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { error, message },
    { status, headers: { "cache-control": "no-store" } },
  );

const localOnly = refuse(
  403,
  "local_process_required",
  "Calls must come from a local process, not a browser page.",
);
export const refuseOrigin = (bearer: string) =>
  bearer.startsWith(GRANT_PREFIX) ? localOnly : HttpServerResponse.empty({ status: 403 });
const expired = HttpServerResponse.empty({ status: 404 });
const signIn = (name: string) =>
  refuse(401, "mcp_sign_in_required", `Sign in to ${name} in Patchy, then try again.`);

interface Caller {
  route: McpGatewayRoute;
  logId: { threadId: ThreadId } | { grantId: string };
  policy: ToolPolicy;
  check: Effect.Effect<ToolPolicy, HttpServerResponse.HttpServerResponse>;
  signInRequired: (handshake: boolean) => Effect.Effect<HttpServerResponse.HttpServerResponse>;
}

const grantDenial = (name: string, reason: string) => {
  switch (reason) {
    case "remote":
      return localOnly;
    case "revoked":
      return refuse(403, "connection_access_revoked", "This connection access was removed.");
    case "signed-out":
      return signIn(name);
    case "denied":
      return refuse(403, "connection_access_denied", `This access does not include ${name}.`);
    default:
      return refuse(
        403,
        "connection_access_needs_approval",
        `Check ${name} in Settings and approve access again.`,
      );
  }
};

export const makeRelayCaller = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const registry = yield* McpSessionRegistry;
  const gateway = yield* McpGateway;
  const projections = yield* ProjectionStoreV2;
  const notices = yield* McpSignInNotices;
  const grants = Option.getOrUndefined(yield* Effect.serviceOption(ConnectionGrants));
  const stillAllowed = Effect.fn("McpGatewayHttp.stillAllowed")(
    function* (threadId: ThreadId, upstream: McpGatewayUpstream) {
      const current = yield* settings.getSettings;
      const thread = yield* projections.getThreadShell(threadId);
      return thread && gatewayStillAllows(current, thread, upstream)
        ? relayToolsOff(current, thread.projectId, upstream.name)
        : undefined;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
  );

  return Effect.fn("RelayCaller.resolve")(function* (
    request: HttpServerRequest.HttpServerRequest,
    bearer: string,
    name: string,
  ): Effect.fn.Return<Caller | HttpServerResponse.HttpServerResponse | undefined> {
    const scope = yield* registry.resolve(bearer);
    if (!scope) {
      if (!grants || !bearer.startsWith(GRANT_PREFIX)) return;
      // Defense in depth: even a tunnel terminating on loopback must not carry a local key.
      const local =
        hasLoopbackPeer(request) &&
        ["cf-ray", "x-forwarded-for", "forwarded", "x-forwarded-host"].every(
          (h) => request.headers[h] === undefined,
        );
      const grant = yield* grants
        .resolve(bearer, name, local)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!grant) return;
      if (typeof grant === "string") return grantDenial(name, grant);
      if (request.method === "GET")
        return HttpServerResponse.empty({ status: 405, headers: { allow: "POST, DELETE" } });
      if (request.method === "DELETE" && !request.headers["mcp-session-id"]) return expired;
      return {
        route: grant.route,
        logId: { grantId: grant.id },
        policy: { kind: "allow", tools: grant.tools },
        check: grant.authorize.pipe(
          Effect.mapError(() => grantDenial(name, "changed")),
          Effect.flatMap((tools) =>
            typeof tools === "string"
              ? Effect.fail(grantDenial(name, tools))
              : Effect.succeed({ kind: "allow" as const, tools }),
          ),
        ),
        signInRequired: () => Effect.succeed(signIn(name)),
      };
    }
    const { threadId, providerSessionId } = scope.thread;
    const route = yield* gateway.upstream(scope, name);
    const names = route && (yield* stillAllowed(threadId, route.upstream));
    if (!route || !names) {
      yield* Effect.logWarning("mcp-gateway.refused", {
        threadId,
        server: name,
        reason: route ? "not_allowed" : "not_routed",
      });
      return expired;
    }
    return {
      route,
      logId: { threadId },
      policy: { kind: "block", names },
      check: Effect.gen(function* () {
        const current = yield* registry.resolve(bearer);
        if (
          current?.thread.providerSessionId !== providerSessionId ||
          current.thread.threadId !== threadId ||
          !(yield* route.active)
        )
          return yield* Effect.fail(expired);
        const disabled = yield* stillAllowed(threadId, route.upstream);
        if (!disabled) return yield* Effect.fail(expired);
        return { kind: "block", names: disabled } as const;
      }),
      signInRequired: (handshake) =>
        Effect.sync(() => route.setSignInRequired(true)).pipe(
          Effect.andThen(handshake ? Effect.void : notices.announce(threadId, name)),
          Effect.as(signIn(name)),
        ),
    };
  });
});

export function relayInterruption(caller: Caller, message: ReturnType<typeof relayMessage>) {
  const { policy, route } = caller;
  const name = Predicate.isObject(message?.params) && message.params.name;
  const change =
    policy.kind === "allow" &&
    message?.method === "tools/call" &&
    typeof name === "string" &&
    policy.tools.some((t) => t.name === name && t.changes);
  let pending = false;
  const unknown = () =>
    HttpServerResponse.jsonUnsafe(
      {
        jsonrpc: "2.0",
        id: message?.id,
        result: {
          isError: true,
          structuredContent: { error: "outcome_unknown" },
          content: [
            { type: "text", text: unknownResult(route.upstream.name, String(name), false) },
          ],
        },
      },
      { headers: { "cache-control": "no-store" } },
    );
  return {
    waiting: change
      ? (value: boolean) => {
          pending = value;
        }
      : undefined,
    lost: () => (pending ? unknown() : undefined),
    ended: Effect.andThen(route.ended, () => {
      if (pending) return Effect.succeed(unknown());
      return policy.kind === "block"
        ? Effect.succeed(expired)
        : caller.check.pipe(Effect.as(expired), Effect.catch(Effect.succeed));
    }),
  };
}
