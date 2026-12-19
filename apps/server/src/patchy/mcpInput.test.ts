import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import { MakeAssistantToolkit } from "./PatchyMakeAssistantTool.ts";

it("advertises connection reads to agents and preserves the tool schemas on the wire", () => {
  const { propose_schedule, list_schedule_tools } = MakeAssistantToolkit.tools;
  expect(advertisedJsonSchema(propose_schedule)).toHaveProperty(
    "properties.schedules.items.properties.check.properties.reads.items.properties.server",
  );
  const parameters = Schema.decodeUnknownSync(
    Schema.toCodecJson(list_schedule_tools.parametersSchema),
  );
  const read = { server: "calendar", tool: "get_event" };
  expect(parameters(read)).toEqual(read);
  const listing = {
    servers: [read.server],
    tools: [
      {
        name: read.tool,
        inputSchema: {
          type: "object",
          properties: { eventId: { type: "string" } },
          required: ["eventId"],
        },
        outputSchema: { type: "object", properties: { status: { type: "string" } } },
      },
    ],
  };
  const encode = Schema.encodeSync(Schema.toCodecJson(list_schedule_tools.successSchema));
  expect(encode(listing)).toEqual(listing);
});

it("pd_mcp_server_update decodes OAuth URLs and rejects misspelled or invalid fields", () => {
  const decode = Schema.decodeUnknownSync(
    Schema.toCodecJson(EnvironmentToolkit.tools.pd_mcp_server_update.parametersSchema),
  );
  const oauth = {
    clientId: "test.apps.googleusercontent.com",
    clientSecret: { stored: true },
    issuer: "https://accounts.google.com",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
  };
  const server = { url: "https://sheetsmcp.googleapis.com/mcp/v1", oauth };
  const name = "google-sheets";
  expect(decode({ name, server }).server).toEqual(server);
  expect(() => decode({ name, server: { ...server, issuer: oauth.issuer } })).toThrow();
  expect(() =>
    decode({
      name,
      server: { ...server, oauth: { ...oauth, tokenEndPoint: oauth.tokenEndpoint } },
    }),
  ).toThrow(/tokenEndPoint/);
  for (const extra of [
    { clientSecret: { stored: true, typo: true } },
    { issuer: "invalid" },
    { tokenEndpoint: "ftp://example.com" },
  ]) {
    expect(() => decode({ name, server: { ...server, oauth: { ...oauth, ...extra } } })).toThrow();
  }
});

it("advertises both OAuth URLs without redundant object constraints", () => {
  const schema = JSON.stringify(
    advertisedJsonSchema(EnvironmentToolkit.tools.pd_mcp_server_update),
  );
  expect(schema).toContain('"issuer"');
  expect(schema).toContain('"tokenEndpoint"');
  expect(schema).not.toContain('"allOf"');
});

it("can read a legacy HTTP issuer even though new remote pins must use HTTPS", () => {
  const decode = Schema.decodeUnknownSync(
    Schema.toCodecJson(EnvironmentToolkit.tools.pd_mcp_servers_read.successSchema),
  );
  const oauth = { clientId: "old", issuer: "http://login.example.com" };
  expect(
    decode({ servers: { docs: { url: "https://docs.example.com", oauth } } }).servers.docs?.oauth,
  ).toEqual(oauth);
});
