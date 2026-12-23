import { TrimmedNonEmptyString } from "@patchy-desktop/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { parseCredentialDestination } from "../mcp/mcpUpstreamDestination.ts";

export const OAuthUrl = TrimmedNonEmptyString.check(
  Schema.makeFilter(
    (url) =>
      parseCredentialDestination(url) !== undefined ||
      "Expected an HTTPS URL or local HTTP URL without credentials.",
  ),
);

// Struct drops extra properties before its checks run. Keep them long enough to report typos.
export function mcpInput<const Fields extends Schema.Struct.Fields>(fields: Fields) {
  return Schema.StructWithRest(Schema.Struct(fields), [
    Schema.Record(Schema.String, Schema.Unknown),
  ]).check(
    Schema.makeFilter((input) => {
      const key = Object.keys(input).find((key) => !Object.hasOwn(fields, key));
      return key === undefined || { path: [key], issue: "Unknown MCP server field" };
    }),
  );
}
