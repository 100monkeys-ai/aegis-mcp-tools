// Every response of the Workers entrypoint (src/worker.ts) carries the
// security headers of src/http/security-headers.ts (zaru ITEM-1493): a
// success, a CORS preflight, the protected-resource metadata, a 404 and a 401
// refusal. Run in workerd through wrangler's local dev server, as
// worker-runtime.worker.test.ts runs it; no route here reaches an upstream,
// so the upstreams point at a stub that answers 404 to everything.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { unstable_dev, type Unstable_DevWorker } from "wrangler";

const EXPECTED: Readonly<Record<string, string>> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": "frame-ancestors 'none'",
};

let stub: Server;
let worker: Unstable_DevWorker;

function assertSecurityHeaders(res: { headers: Headers }, what: string): void {
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(res.headers.get(name), value, `${what}: ${name}`);
  }
}

before(async () => {
  stub = createServer((_req, res) => {
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "stub: no such route" }));
  });
  await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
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
    },
    experimental: { disableExperimentalWarning: true },
  });
});

after(async () => {
  await worker?.stop();
  await new Promise<void>((resolve) => stub?.close(() => resolve()));
});

test("worker security headers: GET /health (200)", async () => {
  const res = await worker.fetch("/health");
  assert.equal(res.status, 200);
  assertSecurityHeaders(res, "GET /health");
  await res.arrayBuffer();
});

test("worker security headers: the protected-resource metadata", async () => {
  const res = await worker.fetch("/.well-known/oauth-protected-resource/mcp/v1");
  assertSecurityHeaders(res, "GET /.well-known/oauth-protected-resource/mcp/v1");
  await res.arrayBuffer();
});

test("worker security headers: a CORS preflight (204)", async () => {
  const res = await worker.fetch("/mcp/v1", {
    method: "OPTIONS",
    headers: {
      Origin: "https://example.test",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization",
    },
  });
  assert.equal(res.status, 204);
  assertSecurityHeaders(res, "OPTIONS /mcp/v1");
  await res.arrayBuffer();
});

test("worker security headers: an unknown path (404)", async () => {
  const res = await worker.fetch("/no-such-route");
  assert.equal(res.status, 404);
  assertSecurityHeaders(res, "GET /no-such-route");
  await res.arrayBuffer();
});

test("worker security headers: /mcp/v1 without a token (401), keeping its WWW-Authenticate", async () => {
  const res = await worker.fetch("/mcp/v1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 401);
  assert.ok(res.headers.get("www-authenticate"));
  assertSecurityHeaders(res, "POST /mcp/v1 without a token");
  await res.arrayBuffer();
});
