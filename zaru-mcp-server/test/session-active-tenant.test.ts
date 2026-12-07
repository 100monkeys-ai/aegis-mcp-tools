import test from "node:test";
import assert from "node:assert/strict";
import { OrchestratorClient } from "../src/mcp/orchestrator-client.js";
import {
  authenticateZaruRequest,
  validateApiKeyWithOrchestrator,
  type ApiKeyIdentity,
} from "../src/middleware/auth.js";

/**
 * Every orchestrator call the server makes for a person acts in the person's
 * validated active tenant (`user.tenantId`, from `x-zaru-active-tenant`,
 * checked against the JWT's memberships by the auth middleware), sent as
 * `X-Tenant-Id` when it is a team tenant (`t-…`); none for the person's own
 * tenant, which the orchestrator takes from the identity (Zaru ADR-0085 W3,
 * AEGIS ADR-111).
 *
 * Production, Zaru conversations 028bd229 (context7) and 0811e115 (Stripe),
 * 2026-12-05, both in a team workspace: `createSession` attested with no
 * `X-Tenant-Id`, so the SEAL session the server lists and invokes under was
 * the person's own tenant's (aegis-core log 19:21:27.823Z: attest with no
 * tenant switch, `attestation completed successfully
 * tenant_id=u-d7f81700…`). The orchestrator lists a session's own servers in
 * the session's tenant, so a server stored in the team's tenant was never
 * listed, and the companion was told only TOOLS_NOT_LISTED.
 */

const TEAM = "t-465fa94f-36a6-464b-b82d-88f2bc07b03e";
const PERSONAL = "u-d7f8170035d349b6b237c391ccc19035";
const EXECUTION = "3f2b8c1e-9d4a-4e6b-8a7f-0c1d2e3f4a5b";
const PROFILE = "5f0c2d1e-8a3b-4c7d-9e6f-0a1b2c3d4e5f";

type Call = { url: string; tenant: string | undefined };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function tenantOf(init: RequestInit | undefined): string | undefined {
  const headers = new Headers(init?.headers);
  return headers.get("x-tenant-id") ?? undefined;
}

function user(tenantId: string | undefined) {
  return {
    userId: "d7f81700-35d3-49b6-b237-c391ccc19035",
    tier: "business",
    securityContext: "zaru-business",
    token: "keycloak-jwt",
    isOperator: false,
    ...(tenantId === undefined ? {} : { tenantId }),
  };
}

function binding(id: string, provider: string) {
  return { id, provider, status: "active", metadata: { service_url: "https://mcp.example.com/mcp" } };
}

function client(calls: Call[], listings: Record<string, unknown[]> = {}) {
  return new OrchestratorClient({
    baseUrl: "http://aegis.test",
    toolDiscoveryUrl: "http://aegis.test/v1/seal/tools",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const tenant = tenantOf(init);
      calls.push({ url, tenant });
      if (url.endsWith("/v1/seal/attest")) return jsonResponse({ security_token: "tok" });
      if (url.endsWith("/v1/seal/invoke")) {
        return jsonResponse({ jsonrpc: "2.0", id: "r", result: { content: [], isError: false } });
      }
      if (url.endsWith("/v1/seal/context-tools")) {
        return jsonResponse({ jsonrpc: "2.0", id: null, result: { tools: [] } });
      }
      if (url.endsWith("/v1/seal/tools")) return jsonResponse({ tools: [] });
      if (url.endsWith("/v1/credentials")) {
        return jsonResponse({ credentials: listings[tenant ?? "personal"] ?? [] });
      }
      if (url.includes("/v1/profiles/")) {
        return jsonResponse({ profile: { name: "Work" } });
      }
      if (url.includes("/v1/executions/")) return new Response("", { status: 200 });
      return jsonResponse({}, 404);
    },
  });
}

test("a team conversation's SEAL session is attested in the team tenant", async () => {
  const calls: Call[] = [];
  await client(calls).invokeTool(user(TEAM), "aegis.agent.list", {}, "r");
  const attest = calls.find((c) => c.url.endsWith("/v1/seal/attest"));
  assert.equal(attest?.tenant, TEAM, "the session was attested outside the team's tenant");
});

test("listing a team conversation's chosen contexts attests in the team tenant", async () => {
  const calls: Call[] = [];
  await client(calls).listContextTools(user(TEAM), { contexts: { context7: "b-1" } });
  const attest = calls.find((c) => c.url.endsWith("/v1/seal/attest"));
  assert.equal(attest?.tenant, TEAM);
});

test("the person's own tenant, or none named, attests with no X-Tenant-Id", async () => {
  const calls: Call[] = [];
  await client(calls).invokeTool(user(PERSONAL), "aegis.agent.list", {}, "r");
  await client(calls).invokeTool(user(undefined), "aegis.agent.list", {}, "r");
  const attests = calls.filter((c) => c.url.endsWith("/v1/seal/attest"));
  assert.deepEqual(
    attests.map((c) => c.tenant),
    [undefined, undefined],
  );
});

test("one person's team and personal sessions are two sessions", async () => {
  const calls: Call[] = [];
  const shared = client(calls);
  await shared.invokeTool(user(TEAM), "aegis.agent.list", {}, "r1");
  await shared.invokeTool(user(undefined), "aegis.agent.list", {}, "r2");
  const attests = calls.filter((c) => c.url.endsWith("/v1/seal/attest"));
  assert.deepEqual(
    attests.map((c) => c.tenant),
    [TEAM, undefined],
  );
});

test("tool discovery for a team conversation names the team tenant", async () => {
  const calls: Call[] = [];
  await client(calls).listTools(user(TEAM));
  const discovery = calls.find((c) => c.url.endsWith("/v1/seal/tools"));
  assert.equal(discovery?.tenant, TEAM);
});

test("a team conversation's execution stream and profile read name the team tenant", async () => {
  const calls: Call[] = [];
  const shared = client(calls);
  await shared.streamExecution(user(TEAM), EXECUTION);
  await shared.getProfile(user(TEAM), PROFILE);
  assert.equal(calls.find((c) => c.url.includes("/v1/executions/"))?.tenant, TEAM);
  assert.equal(calls.find((c) => c.url.includes("/v1/profiles/"))?.tenant, TEAM);
});

test("a team conversation's bindings are the team's and the person's own (AEGIS ADR-158 R14)", async () => {
  const calls: Call[] = [];
  const shared = client(calls, {
    [TEAM]: [binding("team-b", "context7")],
    personal: [binding("own-b", "context7"), binding("team-b", "context7")],
  });
  const ids = await shared.listServerBindings(user(TEAM), "context7");
  assert.deepEqual(ids, ["team-b", "own-b"]);
  const listings = calls.filter((c) => c.url.endsWith("/v1/credentials")).map((c) => c.tenant);
  assert.deepEqual(listings.sort(), [TEAM, undefined].sort());
});

test("the caller's own tenant is never named, though it is a t- tenant (an API key's, a tenant user's)", async () => {
  const calls: Call[] = [];
  await client(calls).invokeTool(
    { ...user(TEAM), ownTenantId: TEAM },
    "aegis.agent.list",
    {},
    "r",
  );
  const attest = calls.find((c) => c.url.endsWith("/v1/seal/attest"));
  assert.equal(attest?.tenant, undefined);
});

// ── An API key acts in the workspace its owner selected (AEGIS ADR-111's
// entry of 2026-12-07; Zaru ADR-0071's Update of the same date) ──────────

/** The caller the server resolves for a key whose validate answer is `answer`. */
async function keyUser(answer: Partial<ApiKeyIdentity>, headers: Record<string, string> = {}) {
  const result = await authenticateZaruRequest(
    { authorization: "Bearer aegis_workspace_key", ...headers },
    {},
    async () => {
      throw new Error("no JWT is verified for a key");
    },
    async () => ({
      user_id: "d7f81700-35d3-49b6-b237-c391ccc19035",
      tenant_id: PERSONAL,
      aegis_role: null,
      zaru_tier: "business",
      scopes: [],
      ...answer,
    }),
  );
  assert.ok("user" in result, JSON.stringify(result));
  return result.user;
}

test("a key in a team workspace is served in the team: its session is attested with X-Tenant-Id", async () => {
  const keyed = await keyUser({ workspace: TEAM });
  assert.equal(keyed.tenantId, TEAM);
  assert.equal(keyed.ownTenantId, PERSONAL);
  const calls: Call[] = [];
  await client(calls).invokeTool(keyed, "aegis.agent.list", {}, "r");
  await client(calls).listTools(keyed);
  assert.equal(calls.find((c) => c.url.endsWith("/v1/seal/attest"))?.tenant, TEAM);
  assert.equal(calls.find((c) => c.url.endsWith("/v1/seal/tools"))?.tenant, TEAM);
});

test("a key in its owner's own workspace attests with no X-Tenant-Id", async () => {
  for (const answer of [{ workspace: PERSONAL }, {}]) {
    const keyed = await keyUser(answer);
    assert.equal(keyed.tenantId, PERSONAL);
    const calls: Call[] = [];
    await client(calls).invokeTool(keyed, "aegis.agent.list", {}, "r");
    assert.equal(calls.find((c) => c.url.endsWith("/v1/seal/attest"))?.tenant, undefined);
  }
});

test("a key's workspace is not moved by x-zaru-active-tenant", async () => {
  const keyed = await keyUser({ workspace: PERSONAL }, { "x-zaru-active-tenant": TEAM });
  assert.equal(keyed.tenantId, PERSONAL);
});

test("a key whose owner left its workspace is refused 403 with the orchestrator's reason", async () => {
  const reason =
    "This key acts in the team workspace Platform, which you are no longer a member of. Choose another workspace for it on the API keys page in Zaru.";
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    jsonResponse({ error: "key_workspace_not_member", message: reason }, 403)) as typeof fetch;
  try {
    const result = await authenticateZaruRequest(
      { authorization: "Bearer aegis_former_key" },
      {},
      async () => {
        throw new Error("no JWT is verified for a key");
      },
      validateApiKeyWithOrchestrator,
    );
    assert.deepEqual(result, { status: 403, error: reason });
  } finally {
    globalThis.fetch = realFetch;
  }
});
