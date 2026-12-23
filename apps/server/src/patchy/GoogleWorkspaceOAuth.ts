import type { McpHttpTransport } from "@patchy-desktop/contracts/agentTools";

const googleIssuer = "https://accounts.google.com";
// Discovery includes broader permissions than Google's MCP setup guide recommends.
// https://developers.google.com/workspace/guides/configure-mcp-servers
const driveScopes = ["drive.readonly", "drive.file"];
const workspaceServers = new Map<string, readonly string[]>([
  [
    "https://gmailmcp.googleapis.com/mcp/v1",
    ["gmail.readonly", "gmail.compose", "gmail.modify", "gmail.settings.basic"],
  ],
  [
    "https://calendarmcp.googleapis.com/mcp/v1",
    [
      "calendar.calendarlist.readonly",
      "calendar.events.freebusy",
      "calendar.events.readonly",
      "calendar.events",
    ],
  ],
  ["https://drivemcp.googleapis.com/mcp/v1", driveScopes],
  ["https://docsmcp.googleapis.com/mcp/v1", [...driveScopes, "documents.readonly", "documents"]],
  [
    "https://sheetsmcp.googleapis.com/mcp/v1",
    [...driveScopes, "spreadsheets.readonly", "spreadsheets"],
  ],
]);

export function workspaceScopes(url: string, advertised: readonly string[]) {
  const scopes = workspaceServers.get(url.replace(/\/$/, ""));
  if (!scopes) return advertised;
  return scopes
    .map((scope) => `https://www.googleapis.com/auth/${scope}`)
    .filter((scope) => advertised.includes(scope));
}

// Supply pins before the normal discovery and grant checks, including for previously saved clients.
// A third-party MCP server can advertise Google as its issuer, too.
export function workspaceOAuth({ url, oauth }: McpHttpTransport) {
  if (
    !oauth?.clientId.endsWith(".apps.googleusercontent.com") ||
    (oauth.issuer !== undefined && oauth.issuer.replace(/\/$/, "") !== googleIssuer) ||
    !workspaceServers.has(url.replace(/\/$/, ""))
  ) {
    return oauth;
  }
  return {
    issuer: googleIssuer,
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    ...oauth,
  };
}
