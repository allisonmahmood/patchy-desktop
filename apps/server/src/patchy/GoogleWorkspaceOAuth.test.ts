import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { McpServerOAuth, ResolvedMcpServer } from "@patchy-desktop/contracts/agentTools";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";

const layer = McpClientOAuth.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "patchy-workspace-oauth-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

const issuer = "https://accounts.google.com";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const gmail = "https://gmailmcp.googleapis.com/mcp/v1";
const server = (url: string, overrides: Partial<McpServerOAuth> = {}): ResolvedMcpServer => ({
  name: "mail",
  transport: {
    type: "http",
    url,
    headers: [],
    oauth: {
      clientId: "test.apps.googleusercontent.com",
      clientSecret: { value: "test-secret", sensitive: true },
      ...overrides,
    },
  },
});

it.effect(
  "signs a saved Workspace client in offline and refreshes only at Google's token URL",
  () => {
    const grants: string[] = [];
    const upstream: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return Response.json({
          authorization_servers: [issuer + "/"],
          scopes_supported: [
            "https://mail.google.com/",
            "https://www.googleapis.com/auth/gmail.metadata",
            "https://www.googleapis.com/auth/gmail.modify",
            "https://www.googleapis.com/auth/gmail.readonly",
            "https://www.googleapis.com/auth/drive",
            "https://www.googleapis.com/auth/drive.file",
            "https://www.googleapis.com/auth/calendar.events",
          ],
        });
      }
      if (url.href === issuer + "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/o/oauth2/v2/auth",
          token_endpoint: tokenEndpoint,
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url.href === tokenEndpoint) {
        const form = await new Request(url, init).formData();
        expect(form.get("client_secret")).toBe("test-secret");
        grants.push(String(form.get("grant_type")));
        return Response.json(
          grants.length === 1
            ? { access_token: "first", expires_in: 60, refresh_token: "refresh" }
            : { access_token: "second", expires_in: 3600 },
        );
      }
      return new Response(null, { status: 404 });
    };
    return Effect.gen(function* () {
      const client = yield* McpClientOAuth.McpClientOAuth;
      for (const service of ["calendar", "docs", "drive", "sheets"]) {
        const { authorizationUrl } = yield* client.start(
          server(`https://${service}mcp.googleapis.com/mcp/v1`),
        );
        const approved = new URL(authorizationUrl);
        expect(approved.origin).toBe(issuer);
        expect(approved.searchParams.get("scope")).toBe(
          "https://www.googleapis.com/auth/" +
            (service === "calendar" ? "calendar.events" : "drive.file"),
        );
      }
      const saved = server(gmail);
      const { authorizationUrl } = yield* client.start(saved);
      const params = new URL(authorizationUrl).searchParams;
      expect(params.get("scope")?.split(" ")).toEqual([
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.modify",
      ]);
      expect(params.get("access_type")).toBe("offline");
      expect(params.get("prompt")).toBe("consent");
      const callback = new URL(params.get("redirect_uri")!);
      callback.searchParams.set("state", params.get("state")!);
      callback.searchParams.set("code", "test-code");
      yield* client.complete(saved, callback.href);
      expect(yield* client.accessToken(saved)).toBe("second");
      expect(grants).toEqual(["authorization_code", "refresh_token"]);
      expect(
        yield* client.accessToken(server(gmail, { tokenEndpoint: tokenEndpoint + "/" })),
      ).toBeUndefined();

      for (const pinned of [
        server(gmail, { issuer: issuer + "/" }),
        server(gmail, { tokenEndpoint }),
        server("https://third-party.example/mcp", { issuer, tokenEndpoint }),
      ]) {
        const { authorizationUrl } = yield* client.start(pinned);
        expect(new URL(authorizationUrl).origin).toBe(issuer);
      }

      for (const other of [
        server("https://third-party.example/mcp"),
        server(gmail, { clientId: "other" }),
        server(gmail, { issuer: "https://different.example" }),
        server(gmail, { tokenEndpoint: tokenEndpoint + "/" }),
      ]) {
        expect((yield* Effect.flip(client.start(other))).untrusted).toBe(true);
      }
    }).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, upstream));
  },
);
