/**
 * How the server names itself to an MCP client at `initialize`: a client
 * shows `title` (else a humanised `name`) for the connection. The server is
 * Zaru; "MCP Server" in its name would be redundant.
 */
export const SERVER_INFO = {
  name: "zaru",
  title: "Zaru",
  version: "1.2.0-beta",
} as const;
