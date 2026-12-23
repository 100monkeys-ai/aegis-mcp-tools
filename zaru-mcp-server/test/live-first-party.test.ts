import test from "node:test";
import assert from "node:assert/strict";
import { authenticateZaruRequest, mcpResource } from "../src/middleware/auth.js";
import { allowedModesFor, offeredCapabilities } from "../src/prompts/index.js";

// AEGIS ADR-110 D2/D4 (DEC-110 CLAUSE-896), aegis-architecture ITEM-29: Live
// Mode is offered only to Zaru Web's own browser client; an external MCP
// client never sees it, whatever `client.runtime` or capabilities it reports.
// The signal is the verified token's `azp` being one of this realm's
// first-party clients (ZARU_FIRST_PARTY_CLIENTS, Zaru ADR-0088 O3), which a
// caller cannot write for itself. An MCP connection's OAuth token, an API
// key and a token of an unlisted configuration never carry it.

const neverValidated = async () => {
  throw new Error("no API key here");
};
const neverResolved = async () => {
  throw new Error("no connection here");
};
const ALL = new Set(["live", "vibecode", "chat-uploads"]);

test("a first-party client's verified token marks the caller with its client", async () => {
  process.env.ZARU_FIRST_PARTY_CLIENTS = "zaru-client,aegis-cli";
  try {
    const result = await authenticateZaruRequest(
      { authorization: "Bearer web-token" },
      {},
      async () => ({ sub: "p-1", zaru_tier: "pro", azp: "zaru-client", scope: "openid profile" }),
      neverValidated,
      neverResolved,
    );
    assert.ok("user" in result);
    assert.equal(result.user.firstPartyClient, "zaru-client");
  } finally {
    delete process.env.ZARU_FIRST_PARTY_CLIENTS;
  }
});

test("with no first-party clients configured, no caller is marked (fail closed)", async () => {
  delete process.env.ZARU_FIRST_PARTY_CLIENTS;
  const result = await authenticateZaruRequest(
    { authorization: "Bearer web-token" },
    {},
    async () => ({ sub: "p-1", zaru_tier: "pro", azp: "zaru-client" }),
    neverValidated,
    neverResolved,
  );
  assert.ok("user" in result);
  assert.equal(result.user.firstPartyClient, undefined);
});

test("an MCP connection's OAuth token is never marked first-party", async () => {
  process.env.ZARU_FIRST_PARTY_CLIENTS = "zaru-client,aegis-cli";
  try {
    const result = await authenticateZaruRequest(
      { authorization: "Bearer conn-token" },
      {},
      async () => ({
        sub: "p-1",
        zaru_tier: "pro",
        azp: "zaru-client",
        scope: "openid zaru-mcp",
        aud: [mcpResource(), "account"],
      }),
      neverValidated,
      async () => ({ connection_id: "c-1", user_id: "p-1", workspace: "u-p-1", profile: null }),
    );
    assert.ok("user" in result);
    assert.ok(result.user.connection);
    assert.equal(result.user.firstPartyClient, undefined);
  } finally {
    delete process.env.ZARU_FIRST_PARTY_CLIENTS;
  }
});

test("live is withheld from a caller that is not a first-party client, whatever it declares", () => {
  const external = { isOperator: false, tier: "pro" };
  const offered = offeredCapabilities(external, ALL);
  assert.equal(offered.has("live"), false);
  assert.equal(offered.has("vibecode"), true);
  assert.equal(offered.has("chat-uploads"), true);
  assert.equal(allowedModesFor(external, offered).includes("live"), false);
});

test("live stays offered to a first-party client that declares it", () => {
  const web = { isOperator: false, tier: "pro", firstPartyClient: "zaru-client" };
  const offered = offeredCapabilities(web, ALL);
  assert.equal(offered.has("live"), true);
  assert.equal(allowedModesFor(web, offered).includes("live"), true);
  assert.equal(offeredCapabilities(web, new Set(["vibecode"])).has("live"), false);
});
