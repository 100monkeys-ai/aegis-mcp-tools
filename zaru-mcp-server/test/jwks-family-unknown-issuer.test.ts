// Regression tests for the realm families' key sets (Zaru ADR-0088 Q4).
//
// A connection token of any `tenant-{slug}` or `team-{slug}` realm on the
// consumer realm's Keycloak is accepted. verifyJwtWithJwks used to read
// `iss` from the unverified token and, for such a realm, allocate a remote
// key set in a cache of 256 that dropped its oldest entry, all before the
// signature was checked. So an unsigned token per made-up slug cost one
// GET to Keycloak's `/realms/<slug>/protocol/openid-connect/certs`, and 257
// of them pushed out every real team's and tenant's key set.
//
// These tests run the real express app behind the real auth middleware,
// with a Keycloak stub and an orchestrator stub on loopback that count
// every request. A realm whose key set this server does not hold yet is
// trusted only after the orchestrator resolves the token's connection.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const VALID_ID = "3f2b8c1e-9d4a-4e6b-8a7f-0c1d2e3f4a5b";
const RESOURCE = "https://mcp.example.test/mcp/v1";
const CLIENT = "6a1f2c3d-0000-4000-8000-00000000c11e";
const TEAM_REALM = "team-t-00000000-0000-4000-8000-0000000000aa";
const TEAM_CERTS = `/realms/${TEAM_REALM}/protocol/openid-connect/certs`;
const BOGUS_SLUG_COUNT = 300;

const keycloakRequests: string[] = [];
const resolves: string[] = [];
const servers: http.Server[] = [];
let keycloakBase = "";
let appPort = 0;
let teamKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

function listen(handler: http.RequestListener): Promise<number> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
}

function issuerOf(bearer: string): unknown {
  try {
    return JSON.parse(Buffer.from(bearer.split(".")[1] ?? "", "base64url").toString()).iss;
  } catch {
    return undefined;
  }
}

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  teamKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };

  const kcPort = await listen((req, res) => {
    keycloakRequests.push(req.url ?? "");
    if (req.url === TEAM_CERTS) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  keycloakBase = `http://127.0.0.1:${kcPort}`;

  // The orchestrator resolves the team realm's connections and refuses
  // every other token, as it does a token no realm of its signed.
  const orchestratorPort = await listen((req, res) => {
    if (req.url === "/v1/mcp-connections/resolve") {
      const bearer = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
      resolves.push(bearer);
      req.resume();
      req.on("end", () => {
        if (issuerOf(bearer) === `${keycloakBase}/realms/${TEAM_REALM}`) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              connection_id: "c-1",
              user_id: "team-person",
              client_id: CLIENT,
              workspace: "t-00000000-0000-4000-8000-0000000000aa",
              profile: null,
            }),
          );
          return;
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: ok\n\n");
  });

  // auth.ts reads these at import time.
  process.env.JWKS_URI = `${keycloakBase}/realms/zaru-consumer/protocol/openid-connect/certs`;
  process.env.KEYCLOAK_SYSTEM_ISSUER = `${keycloakBase}/realms/aegis-system`;
  delete process.env.KEYCLOAK_TRUSTED_ISSUERS;
  process.env.AEGIS_ORCHESTRATOR_URL = `http://127.0.0.1:${orchestratorPort}`;
  process.env.ZARU_MCP_RESOURCE = RESOURCE;
  delete process.env.BYPASS_AUTH;

  const { app } = await import("../src/app.js");
  appPort = await new Promise<number>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    );
    servers.push(server);
  });
});

after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

function b64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** A connection-shaped token nobody signed, of a realm nobody made. */
function bogusConnectionToken(realm: string): string {
  return [
    b64url({ alg: "RS256", typ: "JWT", kid: "k1" }),
    b64url({
      iss: `${keycloakBase}/realms/${realm}`,
      sub: "anyone",
      azp: CLIENT,
      scope: "openid zaru-mcp",
      aud: RESOURCE,
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
    Buffer.from("not-a-signature").toString("base64url"),
  ].join(".");
}

function teamConnectionToken(): Promise<string> {
  return new SignJWT({ zaru_tier: "business", azp: CLIENT, scope: "openid zaru-mcp" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(`${keycloakBase}/realms/${TEAM_REALM}`)
    .setAudience(RESOURCE)
    .setSubject("team-person")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(teamKey);
}

function get(authorization: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: appPort,
        method: "GET",
        path: `/proxy/v1/executions/${VALID_ID}/stream`,
        headers: { authorization },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function sendBogus(prefix: string): Promise<Map<number, number>> {
  const statuses = new Map<number, number>();
  for (let i = 0; i < BOGUS_SLUG_COUNT; i++) {
    const res = await get(`Bearer ${bogusConnectionToken(`${prefix}-bogus-${i}`)}`);
    statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
  }
  return statuses;
}

test("unsigned tokens of made-up team and tenant realms cause no request to Keycloak", async () => {
  keycloakRequests.length = 0;
  const teams = await sendBogus("team");
  const tenants = await sendBogus("tenant");
  const measured = `Keycloak received ${keycloakRequests.length} request(s); statuses ${JSON.stringify([...teams])} ${JSON.stringify([...tenants])}`;
  assert.deepEqual([...teams], [[401, BOGUS_SLUG_COUNT]], measured);
  assert.deepEqual([...tenants], [[401, BOGUS_SLUG_COUNT]], measured);
  assert.deepEqual(keycloakRequests, [], measured);
});

test("a real team's key set survives 300 made-up slugs", async () => {
  keycloakRequests.length = 0;
  const bearer = await teamConnectionToken();

  const first = await get(`Bearer ${bearer}`);
  assert.equal(first.status, 200, first.body);
  assert.deepEqual(keycloakRequests, [TEAM_CERTS], "the team's key set is fetched once");

  const statuses = await sendBogus("team");
  assert.deepEqual([...statuses], [[401, BOGUS_SLUG_COUNT]]);

  const again = await get(`Bearer ${bearer}`);
  assert.equal(again.status, 200, again.body);
  assert.deepEqual(
    keycloakRequests,
    [TEAM_CERTS],
    `the team's key set is still held: Keycloak received ${JSON.stringify(keycloakRequests.slice(0, 5))}${keycloakRequests.length > 5 ? ` and ${keycloakRequests.length - 5} more` : ""}`,
  );
});

test("a made-up realm's token that is no connection's reaches neither Keycloak nor the orchestrator", async () => {
  keycloakRequests.length = 0;
  resolves.length = 0;
  const token = [
    b64url({ alg: "RS256", typ: "JWT", kid: "k1" }),
    b64url({
      iss: `${keycloakBase}/realms/team-not-a-connection`,
      sub: "anyone",
      azp: "zaru-client",
      scope: "openid profile",
      exp: Math.floor(Date.now() / 1000) + 600,
    }),
    Buffer.from("not-a-signature").toString("base64url"),
  ].join(".");
  const res = await get(`Bearer ${token}`);
  assert.equal(res.status, 401, res.body);
  assert.deepEqual(keycloakRequests, []);
  assert.deepEqual(resolves, []);
});
