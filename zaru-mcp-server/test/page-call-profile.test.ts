// A Zaru Web page's tool call (AEGIS ADR-140 Updates, 2026-12-13, D-b
// revised item (c), the "Zaru web" profile) through the container's
// entrypoint: the real Express app of src/app.ts behind the real auth
// middleware, with the orchestrator replaced by the stub of
// context-tools-shared.ts. A page's call through Zaru Web's /api/mcp belongs
// to no conversation; zaru-client's lib/mcp/client-direct.ts sends it with
// `x-zaru-turn: 1`, the person's Zaru web profile as
// `x-zaru-contexts: {"@profile": id}`, and no `x-zaru-conversation`. The
// request core receives for an `aegis.*` call carries exactly
// `_meta: {profile: id}`, the arguments unchanged: the profile is honoured as
// it is for a chat turn, with no conversation.
//
// Two callers: an API key, and the person's own Keycloak token in
// `x-zaru-user-token`, as Zaru Web sends it. The token is signed by a key
// set this file serves at JWKS_URI, under the consumer realm's issuer.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  API_KEY,
  NODE_TOOL,
  PROFILE,
  startContextStub,
  type ContextStub,
} from "./context-tools-shared.js";

let stub: ContextStub;
let keycloak: Server;
let server: Server;
let base: string;
let issuer: string;
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

before(async () => {
  stub = await startContextStub();

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  signingKey = privateKey;
  const jwk = { ...(await exportJWK(publicKey)), kid: "page-call", alg: "RS256" };
  keycloak = createServer((req, res) => {
    if (req.url?.endsWith("/protocol/openid-connect/certs")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => keycloak.listen(0, "127.0.0.1", resolve));
  const keycloakUrl = `http://127.0.0.1:${(keycloak.address() as AddressInfo).port}`;
  issuer = `${keycloakUrl}/realms/zaru-consumer`;

  // auth.ts, orchestrator-client.ts and streamable-http.ts read these at
  // import time.
  process.env.AEGIS_ORCHESTRATOR_URL = stub.url;
  process.env.ZARU_CLIENT_URL = stub.url;
  process.env.JWKS_URI = `${issuer}/protocol/openid-connect/certs`;
  delete process.env.AEGIS_TOOL_DISCOVERY_URL;
  delete process.env.BYPASS_AUTH;
  delete process.env.ZARU_FIRST_PARTY_CLIENTS;
  const { app } = await import("../src/app.js");
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await new Promise<void>((resolve) => keycloak?.close(() => resolve()));
  await stub?.close();
});

/** The person's own Keycloak token, as Zaru Web forwards it. */
function personToken(): Promise<string> {
  return new SignJWT({ tenant_id: "u-page-call-person", zaru_tier: "pro" })
    .setProtectedHeader({ alg: "RS256", kid: "page-call" })
    .setIssuer(issuer)
    .setSubject("page-call-person")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(signingKey);
}

/** The headers zaru-client's client-direct sends for a page's call, and the caller's credential. */
function pageHeaders(credential: Record<string, string>): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "x-zaru-capabilities": "chat-uploads",
    "x-zaru-turn": "1",
    "x-zaru-contexts": JSON.stringify({ "@profile": PROFILE }),
    ...credential,
  };
}

async function pageCall(credential: Record<string, string>) {
  const headers = pageHeaders(credential);
  assert.equal("x-zaru-conversation" in headers, false);
  const before = stub.invoked.length;
  const res = await fetch(`${base}/mcp/v1`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: NODE_TOOL, arguments: { name: "edge-lb" } },
    }),
  });
  assert.equal(res.status, 200, `HTTP ${res.status}: ${await res.clone().text()}`);
  const forwarded = stub.invoked.slice(before) as Array<{
    params: { name: string; arguments: unknown; _meta?: unknown };
  }>;
  assert.equal(forwarded.length, 1, `core received ${forwarded.length} calls`);
  return forwarded[0]!.params;
}

test("a page's aegis.* call with no conversation reaches core with _meta {profile} alone (API key)", async () => {
  const params = await pageCall({ Authorization: `Bearer ${API_KEY}` });
  assert.equal(params.name, NODE_TOOL);
  assert.deepEqual(params.arguments, { name: "edge-lb" });
  assert.deepEqual(params._meta, { profile: PROFILE });
});

test("a page's aegis.* call with no conversation reaches core with _meta {profile} alone (the person's token)", async () => {
  const params = await pageCall({ "x-zaru-user-token": await personToken() });
  assert.equal(params.name, NODE_TOOL);
  assert.deepEqual(params.arguments, { name: "edge-lb" });
  assert.deepEqual(params._meta, { profile: PROFILE });
});
