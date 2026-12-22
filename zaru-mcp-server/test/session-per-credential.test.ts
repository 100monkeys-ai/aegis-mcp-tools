import test from "node:test";
import assert from "node:assert/strict";
import { OrchestratorClient } from "../src/mcp/orchestrator-client.js";
import type { ZaruUser } from "../src/middleware/auth.js";

/**
 * A SEAL session is bound to the credential that attested it (zaru
 * ITEM-1514). The orchestrator bounds a call by the credential behind its
 * session (`session.attested_by`: an API key's or an MCP connection's
 * profile, Zaru ADR-0071 D1-D3); a call's own `_meta.profile` and
 * `_meta.contexts` are only narrowed by it. One `OrchestratorClient` serves
 * every request of its process or isolate (`src/app.ts`, `src/worker.ts`), so
 * a session cached for one credential must never answer another credential
 * of the same person: a key restricted to profile A that found the person's
 * JWT-attested session in the cache would act with no key bound at all, and
 * a JWT caller that found the key's session would be held to the key's
 * profile.
 */

const PERSON = "d7f81700-35d3-49b6-b237-c391ccc19035";
const PERSONAL = "u-d7f8170035d349b6b237c391ccc19035";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function caller(token: string, extra: Partial<ZaruUser> = {}): ZaruUser {
  return {
    userId: PERSON,
    tier: "business",
    securityContext: "zaru-business",
    token,
    isOperator: false,
    tenantId: PERSONAL,
    ownTenantId: PERSONAL,
    ...extra,
  };
}

type Seen = { attestedWith: string[]; invokedWith: string[] };

/** One shared client; each attest answers a new session token, `session-<n>`. */
function sharedClient(seen: Seen): OrchestratorClient {
  let sessions = 0;
  return new OrchestratorClient({
    baseUrl: "http://aegis.test",
    toolDiscoveryUrl: "http://aegis.test/v1/seal/tools",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const bearer = new Headers(init?.headers).get("authorization") ?? "";
      if (url.endsWith("/v1/seal/attest")) {
        seen.attestedWith.push(bearer);
        sessions += 1;
        return jsonResponse({ security_token: `session-${sessions}` });
      }
      if (url.endsWith("/v1/seal/invoke")) {
        seen.invokedWith.push(bearer);
        return jsonResponse({ jsonrpc: "2.0", id: "r", result: { content: [], isError: false } });
      }
      if (url.endsWith("/v1/seal/context-tools")) {
        seen.invokedWith.push(bearer);
        return jsonResponse({ jsonrpc: "2.0", id: null, result: { tools: [] } });
      }
      return jsonResponse({}, 404);
    },
  });
}

test("an API key never reuses the session its owner's JWT attested", async () => {
  const seen: Seen = { attestedWith: [], invokedWith: [] };
  const shared = sharedClient(seen);
  await shared.invokeTool(caller("keycloak-jwt"), "aegis.agent.list", {}, "r1");
  await shared.invokeTool(
    caller("aegis_key_profile_a", { keyProfile: "profile-a" }),
    "aegis.agent.list",
    {},
    "r2",
    { profile: "profile-b" },
  );
  assert.deepEqual(
    seen.attestedWith,
    ["Bearer keycloak-jwt", "Bearer aegis_key_profile_a"],
    "the key's call was sent under the session the JWT attested",
  );
  assert.deepEqual(seen.invokedWith, ["Bearer session-1", "Bearer session-2"]);
});

test("a JWT caller never reuses the session an API key of the same person attested", async () => {
  const seen: Seen = { attestedWith: [], invokedWith: [] };
  const shared = sharedClient(seen);
  await shared.invokeTool(
    caller("aegis_key_profile_a", { keyProfile: "profile-a" }),
    "aegis.agent.list",
    {},
    "r1",
  );
  await shared.invokeTool(caller("keycloak-jwt"), "aegis.agent.list", {}, "r2");
  assert.deepEqual(seen.attestedWith, ["Bearer aegis_key_profile_a", "Bearer keycloak-jwt"]);
  assert.deepEqual(seen.invokedWith, ["Bearer session-1", "Bearer session-2"]);
});

test("an MCP connection never reuses the session its owner's JWT attested", async () => {
  const seen: Seen = { attestedWith: [], invokedWith: [] };
  const shared = sharedClient(seen);
  await shared.invokeTool(caller("keycloak-jwt"), "aegis.agent.list", {}, "r1");
  await shared.listContextTools(
    caller("connection-oauth-token", {
      keyProfile: "profile-a",
      connection: { id: "conn-1", clientName: "Claude" },
    }),
    { profile: "profile-b" },
  );
  assert.deepEqual(seen.attestedWith, ["Bearer keycloak-jwt", "Bearer connection-oauth-token"]);
  assert.deepEqual(seen.invokedWith, ["Bearer session-1", "Bearer session-2"]);
});

test("one credential's calls still share its one session", async () => {
  const seen: Seen = { attestedWith: [], invokedWith: [] };
  const shared = sharedClient(seen);
  await shared.invokeTool(caller("keycloak-jwt"), "aegis.agent.list", {}, "r1");
  await shared.invokeTool(caller("keycloak-jwt"), "aegis.agent.list", {}, "r2");
  assert.deepEqual(seen.attestedWith, ["Bearer keycloak-jwt"]);
  assert.deepEqual(seen.invokedWith, ["Bearer session-1", "Bearer session-1"]);
});
