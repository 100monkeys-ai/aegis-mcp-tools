// MCP clients connected to Zaru by OAuth (Zaru ADR-0088 O2, O4, O6), in the
// Workers runtime: wrangler's local dev server with the staging environment,
// its upstreams replaced by a stub on loopback standing in for Keycloak (a
// JWKS for the consumer realm and a tenant realm) and the orchestrator (the
// connection resolve route and the SEAL tool listing).
//
// What these prove: both protected-resource documents answer, naming the
// resource and every trusted realm as an authorization server; every 401 on
// /mcp/v1 carries WWW-Authenticate with resource_metadata and the scopes; a
// connection's token is accepted only when its aud names the resource, is
// resolved on every call with its own token, acts in the connection's
// workspace (X-Tenant-Id for a team) and is listed no connection's tool
// until a profile is chosen; the orchestrator's refusals are passed on; and
// Zaru Web's token keeps its path, never resolved.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from "jose";
import { unstable_dev, type Unstable_DevWorker } from "wrangler";

const RESOURCE = "https://mcp.example.test/mcp/v1";
const METADATA_URL = "https://mcp.example.test/.well-known/oauth-protected-resource/mcp/v1";
const CLIENT = "6a1f2c3d-0000-4000-8000-00000000c11e";
const TEAM = "t-00000000-0000-4000-8000-0000000000aa";

let stub: Server;
let stubUrl: string;
let worker: Unstable_DevWorker;
let signingKey: CryptoKey;
let jwk: Record<string, unknown>;

/** What the stub answers to resolve, by the token's `sub`. */
const resolveAnswers = new Map<string, { status: number; body: unknown }>();
/** Each resolve call's bearer token. */
const resolved: string[] = [];
/** Each tool listing's headers. */
const listings: Record<string, string | string[] | undefined>[] = [];

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

function startStub(): Promise<void> {
  stub = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (/^\/realms\/[^/]+\/protocol\/openid-connect\/certs$/.test(url.pathname)) {
      sendJson(200, { keys: [jwk] });
      return;
    }
    if (url.pathname === "/v1/mcp-connections/resolve" && req.method === "POST") {
      await readBody(req);
      const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      resolved.push(token);
      const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()).sub;
      const answer = resolveAnswers.get(sub) ?? { status: 500, body: { error: "stub: no answer" } };
      sendJson(answer.status, answer.body);
      return;
    }
    if (url.pathname === "/v1/seal/tools" && req.method === "GET") {
      listings.push({ ...req.headers });
      sendJson(200, {
        tools: [
          { name: "aegis.stub.echo", description: "Echo", inputSchema: { type: "object", properties: {} } },
          { name: "gmail.send", description: "Send mail", inputSchema: { type: "object", properties: {} } },
        ],
      });
      return;
    }
    sendJson(404, { error: "stub: no such route" });
  });
  return new Promise((resolve) => {
    stub.listen(0, "127.0.0.1", () => {
      const { port } = stub.address() as AddressInfo;
      stubUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
}

async function token(
  sub: string,
  claims: Record<string, unknown>,
  realm = "zaru-consumer",
): Promise<string> {
  return new SignJWT({ zaru_tier: "pro", tenant_id: `u-${sub}`, ...claims })
    .setProtectedHeader({ alg: "RS256", kid: "stub" })
    .setIssuer(`${stubUrl}/realms/${realm}`)
    .setSubject(sub)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(signingKey);
}

function connectionToken(sub: string, aud: string[] = [RESOURCE, "account"]) {
  return token(sub, { azp: CLIENT, scope: "openid zaru-mcp offline_access", aud });
}

async function mcp(body: unknown, bearer?: string) {
  return worker.fetch("/mcp/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} };

function assertChallenge(response: { status: number; headers: { get(name: string): string | null } }) {
  assert.equal(response.status, 401);
  const challenge = response.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /^Bearer /);
  assert.ok(challenge.includes('realm="Zaru MCP"'), challenge);
  assert.ok(challenge.includes(`resource_metadata="${METADATA_URL}"`), challenge);
  assert.ok(challenge.includes('scope="zaru-mcp offline_access"'), challenge);
}

before(async () => {
  const pair = await generateKeyPair("RS256");
  signingKey = pair.privateKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "stub", alg: "RS256", use: "sig" };
  await startStub();
  worker = await unstable_dev("src/worker.ts", {
    config: "wrangler.jsonc",
    env: "staging",
    ip: "127.0.0.1",
    port: 0,
    logLevel: "warn",
    persist: false,
    vars: {
      AEGIS_ORCHESTRATOR_URL: stubUrl,
      ZARU_CLIENT_URL: stubUrl,
      JWKS_URI: `${stubUrl}/realms/zaru-consumer/protocol/openid-connect/certs`,
      KEYCLOAK_TRUSTED_ISSUERS: `${stubUrl}/realms/tenant-acme`,
      ZARU_MCP_RESOURCE: RESOURCE,
    },
    experimental: { disableExperimentalWarning: true },
  });
});

after(async () => {
  await worker?.stop();
  stub?.close();
});

for (const path of ["/.well-known/oauth-protected-resource/mcp/v1", "/.well-known/oauth-protected-resource"]) {
  test(`${path} describes the resource and its authorization servers, unauthenticated`, async () => {
    const response = await worker.fetch(path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    assert.deepEqual(await response.json(), {
      resource: RESOURCE,
      resource_name: "Zaru",
      authorization_servers: [`${stubUrl}/realms/zaru-consumer`, `${stubUrl}/realms/tenant-acme`],
      bearer_methods_supported: ["header"],
      scopes_supported: ["zaru-mcp", "offline_access"],
    });
  });
}

test("a call with no credential is challenged to OAuth", async () => {
  assertChallenge(await mcp(LIST));
});

test("a call with a bad credential is challenged to OAuth", async () => {
  assertChallenge(await mcp(LIST, "not-a-token"));
});

test("a connection's token not issued for this resource is refused and challenged", async () => {
  resolveAnswers.set("aud-less", { status: 200, body: { workspace: "u-aud-less", profile: null } });
  const before = resolved.length;
  assertChallenge(await mcp(LIST, await connectionToken("aud-less", ["account"])));
  assert.equal(resolved.length, before, "never resolved");
});

test("a new connection acts in its person's workspace and is listed no connection's tool", async () => {
  resolveAnswers.set("first-call", {
    status: 200,
    body: { connection_id: "c-1", user_id: "first-call", client_id: CLIENT, client_name: "Gemini", workspace: "u-first-call", profile: null },
  });
  const bearer = await connectionToken("first-call");
  const response = await mcp(LIST, bearer);
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { result: { tools: { name: string }[] } };
  const names = body.result.tools.map((t) => t.name);
  assert.ok(names.includes("aegis.stub.echo"), names.join(","));
  assert.ok(!names.includes("gmail.send"), `no connection's tool: ${names.join(",")}`);
  assert.ok(resolved.includes(bearer), "resolved with the client's own token");
});

test("a connection in a team workspace with a profile acts there under that profile", async () => {
  resolveAnswers.set("teamed", {
    status: 200,
    body: { connection_id: "c-2", user_id: "teamed", client_id: CLIENT, client_name: "Gemini", workspace: TEAM, profile: "profile-1" },
  });
  const before = listings.length;
  const response = await mcp(LIST, await connectionToken("teamed"));
  assert.equal(response.status, 200, await response.clone().text());
  const body = (await response.json()) as { result: { tools: { name: string }[] } };
  assert.ok(body.result.tools.some((t) => t.name === "gmail.send"));
  const listing = listings.slice(before).at(-1);
  assert.ok(listing, "the tools were listed");
  assert.equal(listing["x-tenant-id"], TEAM);
});

test("a connection whose person left its team is refused with the orchestrator's sentence", async () => {
  const sentence =
    "This connection acts in the team workspace Platform, which you are no longer a member of. Choose another workspace for it on the Connected clients page in Zaru.";
  resolveAnswers.set("former", {
    status: 403,
    body: { error: "connection_workspace_not_member", message: sentence },
  });
  const response = await mcp(LIST, await connectionToken("former"));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: sentence });
});

test("a revoked connection is refused and challenged", async () => {
  resolveAnswers.set("revoked", { status: 401, body: { error: "connection_revoked" } });
  assertChallenge(await mcp(LIST, await connectionToken("revoked")));
});

test("a tenant realm's connection is accepted", async () => {
  resolveAnswers.set("tenant-person", {
    status: 200,
    body: { connection_id: "c-3", user_id: "tenant-person", client_id: CLIENT, client_name: "Gemini", workspace: "u-tenant-person", profile: null },
  });
  const response = await mcp(
    LIST,
    await token("tenant-person", { azp: CLIENT, scope: "openid zaru-mcp", aud: RESOURCE }, "tenant-acme"),
  );
  assert.equal(response.status, 200, await response.clone().text());
});

test("Zaru Web's token keeps its path and is never resolved", async () => {
  const bearer = await token("web-person", { azp: "zaru-client", scope: "openid profile agent:execute" });
  const response = await mcp(LIST, bearer);
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(!resolved.includes(bearer));
});
