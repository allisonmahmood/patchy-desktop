import type { McpHttpTransport } from "@patchy-desktop/contracts";

const googleIssuer = "https://accounts.google.com";
const workspaceServers = new Set(
  ["gmail", "calendar", "drive", "docs", "sheets"].map(
    (service) => `https://${service}mcp.googleapis.com/mcp/v1`,
  ),
);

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
