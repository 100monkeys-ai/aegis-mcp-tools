import test from "node:test";
import assert from "node:assert/strict";
import { SERVER_INFO } from "../src/mcp/server-info.js";
import { protectedResourceMetadata } from "../src/middleware/auth.js";

// A client names a connection by what the server tells it. The server is
// Zaru; "MCP Server" in its name is redundant (Jeshua, 2026-12-08: Gemini
// showed "Zaru MCP Server", humanised from serverInfo.name "zaru-mcp-server").

test("initialize names the server Zaru, by its title and its name", () => {
  assert.equal(SERVER_INFO.title, "Zaru");
  assert.equal(SERVER_INFO.name, "zaru");
  assert.match(SERVER_INFO.version, /^\d+\.\d+\.\d+/);
});

test("the protected-resource metadata names the resource Zaru (RFC 9728 resource_name)", () => {
  assert.equal(protectedResourceMetadata().resource_name, "Zaru");
});
