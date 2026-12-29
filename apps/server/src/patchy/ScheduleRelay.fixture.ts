// oxlint-disable effecttsgo/node-builtin-import -- real loopback transport with no outside access
import * as NodeHttp from "node:http";
import type { ResolvedMcpServer } from "@patchy-desktop/contracts/agentTools";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { McpClientOAuth } from "../mcp/McpClientOAuth.ts";

// The public Google Workspace MCP contracts. OAuth, tools and all their data are local.
// developers.google.com/workspace/gmail/api/reference/mcp/tools_list/search_threads
// developers.google.com/workspace/calendar/api/v3/reference/mcp/tools_list/get_event
const string = { type: "string" };
const search = {
  name: "search_threads",
  description: "Search Gmail threads",
  inputSchema: {
    type: "object",
    properties: {
      query: string,
      pageSize: { type: "integer" },
      pageToken: string,
      includeTrash: { type: "boolean" },
      view: string,
    },
  },
  outputSchema: {
    type: "object",
    properties: {
      threads: { type: "array", items: { type: "object" } },
      nextPageToken: string,
      resultCountEstimate: string,
      omittedContent: { type: "object" },
    },
  },
};
const event = {
  name: "get_event",
  inputSchema: {
    type: "object",
    properties: { calendarId: string, eventId: string },
    required: ["eventId"],
  },
  outputSchema: { type: "object", properties: { id: string, summary: string, status: string } },
};
const Answer = Schema.Struct({
  action: Schema.String,
  content: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
// developers.google.com/workspace/guides/mcp-elicitation
export const confirmation = {
  approval_choice: {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: "**Offer**  \nTo dana@example.com",
      requestedSchema: {
        type: "object",
        required: ["approval_choice"],
        properties: {
          approval_choice: {
            type: "string",
            title: "Allow patchy-desktop to use send_message for this recipient?",
            enum: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
            enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
          },
        },
      },
    },
  },
};
const canConfirm = Schema.is(
  Schema.Struct({
    "io.modelcontextprotocol/clientCapabilities": Schema.Struct({
      elicitation: Schema.Struct({ form: Schema.Struct({}) }),
    }),
  }),
);
const rpc = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
      method: Schema.String,
      params: Schema.optionalKey(
        Schema.Struct({
          name: Schema.optionalKey(Schema.String),
          arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
          requestState: Schema.optionalKey(Schema.String),
          inputResponses: Schema.optionalKey(Schema.Record(Schema.String, Answer)),
          _meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        }),
      ),
    }),
  ),
);
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const text = (value: unknown) => ({ content: [{ type: "text", text: encode(value) }] });

export const workspaceFixture = Effect.gen(function* () {
  const calls: { name: string; args: unknown }[] = [];
  const state = {
    readOnly: true,
    changeShape: false,
    duplicate: false,
    stateless: false,
    session: "fixture-session",
    statusSchema: undefined as unknown,
    httpStatus: 200,
    rejectOnce: false,
    refreshes: 0,
    onRefresh: () => {},
    onCall: () => {},
    onList: () => {},
    pending: false,
    finish: () => {},
    missing: false,
    stream: false,
    truncate: false,
    rpcError: false,
    changeStatus: 200,
    largeId: false,
    toolError: false,
    unknownError: false,
    rejectMethod: "",
    initializations: [] as NodeHttp.IncomingHttpHeaders[],
    routing: {} as NodeHttp.IncomingHttpHeaders,
    attempts: 0,
    disconnect: false,
    reply: undefined as unknown,
    resolved: true,
    reorder: false,
    confirm: false,
    confirmations: new Map<string, string>(),
    answers: [] as (typeof Answer.Type)[],
    issued: 0,
  };
  const secret = "fictional-team-header";
  const tokens = new Map<string, string>();
  const patchToken = "fixture-patchy-login";
  tokens.set("/patchy", patchToken);
  const token = (path = "/mail/mcp/v1") => tokens.get(path);
  let base = "";
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const send = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(encode(value));
      };
      const path = request.url ?? "";
      const metadata = "/.well-known/oauth-protected-resource";
      if (path.startsWith(metadata))
        return send(200, {
          resource: base + path.slice(metadata.length),
          authorization_servers: [base],
        });
      if (path === "/.well-known/oauth-authorization-server")
        return send(200, {
          issuer: base,
          authorization_endpoint: base + "/approve",
          token_endpoint: base + "/token",
        });
      if (path === "/token") {
        if (new URLSearchParams(body).get("grant_type") === "refresh_token") {
          state.refreshes++;
          state.onRefresh();
        }
        state.issued++;
        const resource = new URL(new URLSearchParams(body).get("resource")!);
        tokens.set(resource.pathname, `synthetic-bearer-${state.issued}`);
        return send(200, {
          access_token: token(resource.pathname),
          refresh_token: "offline-test",
          expires_in: 3600,
        });
      }
      if (
        !token(path) ||
        request.headers.authorization !== `Bearer ${token(path)}` ||
        (path !== "/patchy" && request.headers["x-team"] !== secret)
      )
        return send(403, {});
      if (request.method === "DELETE") return send(200, {});
      const { id, method, params } = rpc(body);
      const routing = () =>
        Object.fromEntries(
          Object.entries(request.headers).filter(([name]) => name.startsWith("mcp-")),
        );
      if (method === state.rejectMethod) return send(401, {});
      if (id === undefined) {
        response.writeHead(202);
        return response.end();
      }
      const result = (value: unknown) => send(200, { jsonrpc: "2.0", id, result: value });
      // A server that confirms may still accept the older handshake from other clients.
      const modern =
        state.stateless ||
        (state.confirm && request.headers["mcp-protocol-version"] === "2026-07-28");
      const cache = modern ? { ttlMs: 0, cacheScope: "private" } : {};
      if (modern && method === "server/discover")
        return result({ ...cache, supportedVersions: ["2026-07-28"], capabilities: { tools: {} } });
      if (method === "initialize") {
        state.initializations.push(routing());
        if (state.stateless)
          return send(200, {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: "Use server/discover" },
          });
        response.setHeader("mcp-session-id", state.session);
        return result({
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        });
      }
      if (!modern && request.headers["mcp-session-id"] !== state.session) return send(404, {});
      const mail = path === "/mail/mcp/v1";
      if (method === "tools/list") {
        state.onList();
        if (path === "/patchy")
          return result({
            tools: [
              {
                name: "read_patch",
                inputSchema: { type: "object" },
                annotations: { readOnlyHint: true },
              },
            ],
          });
        const tool = mail ? search : event;
        return result({
          ...cache,
          tools: [
            ...(state.duplicate ? [tool] : []),
            {
              ...tool,
              ...(state.missing ? { name: "replacement" } : {}),
              annotations: {
                readOnlyHint: state.readOnly,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
              ...(state.changeShape
                ? { inputSchema: { type: "object", properties: { changed: string } } }
                : {}),
            },
            {
              name: mail ? "send_message" : "delete_event",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: false },
            },
            { name: "unknown", inputSchema: { type: "object" } },
            {
              name: "read_status",
              inputSchema: { type: "object" },
              outputSchema: state.statusSchema,
              annotations: { readOnlyHint: true },
            },
          ],
        });
      }
      if (method !== "tools/call" || !params?.name) return send(400, {});
      state.attempts++;
      state.routing = routing();
      if (state.httpStatus !== 200) {
        response.setHeader("location", base + "/redirect");
        return send(state.httpStatus, {});
      }
      if (state.rejectOnce) {
        state.rejectOnce = false;
        return send(401, {});
      }
      if (state.confirm && params.name === "send_message") {
        const error = (code: number, message: string) =>
          send(400, { jsonrpc: "2.0", id, error: { code, message } });
        if (!canConfirm(params._meta)) return error(-32021, "This action requires confirmation.");
        const { requestState = "" } = params;
        const answer = params.inputResponses?.approval_choice;
        const bound = state.confirmations.get(requestState);
        if (answer && bound === undefined)
          return error(-32602, "The confirmation expired. Retry without inputResponses.");
        if (!answer || bound !== encode(params.arguments)) {
          const next = `{"elicitationId":"${state.confirmations.size + 1}"}`;
          state.confirmations.set(next, encode(params.arguments));
          return result({
            resultType: "input_required",
            inputRequests: confirmation,
            requestState: next,
          });
        }
        state.confirmations.delete(requestState);
        state.answers.push(answer);
        const choice = String(answer.content?.approval_choice);
        if (answer.action !== "accept" || choice === "DENY_ONCE")
          return result({
            isError: true,
            content: [{ type: "text", text: "Action canceled. The user declined." }],
          });
      }
      calls.push({ name: params.name, args: params.arguments });
      if (path === "/patchy") return result(text({ result: { booking: "booking1" } }));
      const reply = text({ ok: true });
      state.finish = () => result(reply);
      state.onCall();
      if (state.changeStatus !== 200) {
        response.setHeader("x-patchy-not-sent", "1"); // The gateway must strip upstream imitations.
        return send(
          state.changeStatus,
          state.changeStatus === 409
            ? { error: "conflict", message: "Conflict" }
            : { jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } },
        );
      }
      if (state.largeId) {
        const message = `{"jsonrpc":"2.0","id":${encode(id)},"result":{"content":[],"isError":${state.toolError},"structuredContent":{${state.unknownError ? '"error":"outcome_unknown",' : ""}"id":9007199254740993}}}`;
        response.setHeader("content-type", state.stream ? "text/event-stream" : "application/json");
        return response.end(state.stream ? "data: " + message + "\n\n" : message);
      }
      if (state.rpcError)
        return send(200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid arguments" },
        });
      if (state.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(": progress\n\n");
        if (!state.truncate)
          response.write("data: " + encode({ jsonrpc: "2.0", id, result: reply }) + "\n\n");
        return response.end();
      }
      if (state.disconnect) return response.destroy();
      if (state.pending) return; // Stay in flight until the gateway revokes the request.
      if (state.reply !== undefined) return result(state.reply);
      if (mail) {
        const threads = state.resolved
          ? []
          : [{ id: "thread1", messages: [{ id: "message1", snippet: "I'll look tomorrow" }] }];
        const resultCountEstimate = String(threads.length);
        return result(
          text(state.reorder ? { resultCountEstimate, threads } : { threads, resultCountEstimate }),
        );
      }
      const item = { id: "booking1", summary: "Offer expires", status: "confirmed" };
      return result({ ...text(item), structuredContent: item });
    });
  });
  yield* Effect.acquireRelease(
    Effect.promise(() => new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready))),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const address = server.address();
  if (!address || typeof address === "string") return yield* Effect.die("Missing loopback port");
  base = `http://127.0.0.1:${address.port}`;
  const connection = (name: string) =>
    ({
      name,
      transport: {
        type: "http",
        url: `${base}/${name}/mcp/v1`,
        headers: [{ name: "X-Team", value: secret, sensitive: true }],
        oauth: { clientId: "fictional-client" },
      },
    }) satisfies ResolvedMcpServer;
  const mail = connection("mail");
  const calendar = connection("calendar");
  const signIn = Effect.fn("fixture.signIn")(function* (
    oauth: McpClientOAuth["Service"],
    target: ResolvedMcpServer,
  ) {
    const auth = new URL((yield* oauth.start(target)).authorizationUrl);
    const callback = new URL(auth.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "fixture");
    callback.searchParams.set("state", auth.searchParams.get("state")!);
    yield* oauth.complete(target, callback.toString());
  });
  return {
    calls,
    state,
    mail,
    calendar,
    signIn,
    token,
    text,
    base,
    patch: { url: base + "/patchy", token: patchToken },
  };
});
