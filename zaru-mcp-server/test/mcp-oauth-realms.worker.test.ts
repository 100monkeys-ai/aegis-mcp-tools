// MCP connections from Enterprise tenants' and teams' realms, and other
// clients' tokens (Zaru ADR-0088 Q4, O3), in the Workers runtime against a
// stub Keycloak (a JWKS for every realm) and orchestrator.
//
// What these prove: a connection token of any tenant-* or team-* realm on
// the consumer realm's Keycloak is verified against that realm's key set
// and resolved, with no list of realms configured; such a realm's token
// that is no connection's is refused and challenged, as is an issuer whose
// realm name is no tenant slug; a token of a client other than the consumer
// realm's own (ZARU_FIRST_PARTY_CLIENTS) is accepted only as a
// connection's, the rest refused and challenged before any call upstream;
// the consumer realm's own clients keep their path.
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
      ZARU_MCP_RESOURCE: RESOURCE,
      ZARU_FIRST_PARTY_CLIENTS: "zaru-client,aegis-cli",
    },
    experimental: { disableExperimentalWarning: true },
  });
});

after(async () => {
  await worker?.stop();
  stub?.close();
});

const TEAM_REALM = `team-${TEAM}`;

function answer(sub: string) {
  resolveAnswers.set(sub, {
    status: 200,
    body: { connection_id: `c-${sub}`, user_id: sub, client_id: CLIENT, client_name: "Gemini", workspace: TEAM, profile: null },
  });
}

test("an Enterprise team realm's connection token is verified against its realm and resolved", async () => {
  answer("team-person");
  const bearer = await token("team-person", { azp: CLIENT, scope: "openid zaru-mcp", aud: RESOURCE }, TEAM_REALM);
  const response = await mcp(LIST, bearer);
  assert.equal(response.status, 200, await response.clone().text());
  assert.ok(resolved.includes(bearer), "resolved with its own token");
});

test("an Enterprise tenant realm's connection token is accepted with no realm list configured", async () => {
  answer("tenant-person");
  const bearer = await token("tenant-person", { azp: CLIENT, scope: "zaru-mcp", aud: [RESOURCE] }, "tenant-acme-corp");
  const response = await mcp(LIST, bearer);
  assert.equal(response.status, 200, await response.clone().text());
});

test("a team realm's token that is no connection's is refused and challenged", async () => {
  const before = resolved.length;
  assertChallenge(await mcp(LIST, await token("team-web", { azp: "zaru-client", scope: "openid profile" }, TEAM_REALM)));
  assert.equal(resolved.length, before, "never resolved");
});

test("an issuer whose realm name is no tenant slug is refused and challenged", async () => {
  for (const realm of ["tenant-Acme", "team-", "tenant--x", "zaru-staging"]) {
    assertChallenge(await mcp(LIST, await token("odd", { azp: CLIENT, scope: "zaru-mcp", aud: RESOURCE }, realm)));
  }
});

test("another client's consumer token without the connection scope is refused and challenged, upstream never called", async () => {
  const listed = listings.length;
  const before = resolved.length;
  for (const scope of ["openid profile roles", "offline_access"]) {
    assertChallenge(await mcp(LIST, await token("dcr-person", { azp: CLIENT, scope, aud: "account" })));
  }
  assert.equal(listings.length, listed, "no tool listing upstream");
  assert.equal(resolved.length, before, "never resolved");
});

test("the consumer realm's own clients keep their path", async () => {
  for (const azp of ["zaru-client", "aegis-cli"]) {
    const response = await mcp(LIST, await token(`own-${azp}`, { azp, scope: "openid profile" }));
    assert.equal(response.status, 200, `${azp}: ${await response.clone().text()}`);
  }
});
