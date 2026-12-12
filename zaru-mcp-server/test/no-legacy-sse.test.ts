// The legacy SSE transport (GET /mcp/v1/sse, POST /mcp/v1/messages) is not
// served. Its message endpoint authenticated nothing: a session id, which is
// logged and travels in a query string, was enough to post JSON-RPC calls
// as the user who opened the stream. The Worker never served it; the
// Streamable HTTP transport on /mcp/v1 authenticates every request.
//
// These tests run the real express app behind the real auth middleware.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const servers: http.Server[] = [];
let appPort = 0;
let token = "";

function listen(handler: http.RequestListener): Promise<number> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
}

before(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const kcPort = await listen((req, res) => {
    if (req.url === "/realms/zaru-consumer/protocol/openid-connect/certs") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ keys: [jwk] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const orchestratorPort = await listen((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ tools: [] }));
  });
  process.env.JWKS_URI = `http://127.0.0.1:${kcPort}/realms/zaru-consumer/protocol/openid-connect/certs`;
  process.env.AEGIS_ORCHESTRATOR_URL = `http://127.0.0.1:${orchestratorPort}`;
  delete process.env.BYPASS_AUTH;

  const { app } = await import("../src/app.js");
  appPort = await new Promise<number>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    );
    servers.push(server);
  });
  token = await new SignJWT({ zaru_tier: "free", tenant_id: "u-caller" })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(`http://127.0.0.1:${kcPort}/realms/zaru-consumer`)
    .setSubject("caller")
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(privateKey);
});

after(() => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

// Opens GET /mcp/v1/sse as the caller. Resolves with the status and, for a
// stream, the session id its `endpoint` event names.
function openStream(): Promise<{ status: number; sessionId?: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: appPort,
        method: "GET",
        path: "/mcp/v1/sse",
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve({ status: res.statusCode ?? 0 });
          return;
        }
        let buf = "";
        res.on("data", (chunk) => {
          buf += chunk.toString();
          const m = buf.match(/sessionId=([0-9a-f-]+)/);
          if (m) resolve({ status: 200, sessionId: m[1] });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("a message for an open SSE session is never accepted without credentials", async () => {
  const stream = await openStream();
  if (stream.status !== 200) return; // not served: nothing to post to
  const res = await fetch(
    `http://127.0.0.1:${appPort}/mcp/v1/messages?sessionId=${stream.sessionId}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    },
  );
  assert.ok(
    res.status === 401 || res.status === 404,
    `an unauthenticated message was answered ${res.status}`,
  );
});

test("the legacy SSE transport is not served", async () => {
  const stream = await openStream();
  assert.equal(stream.status, 404);
  const res = await fetch(`http://127.0.0.1:${appPort}/mcp/v1/messages?sessionId=x`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 404);
});
