import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  authenticateZaruRequest,
  bypassAuthRefusal,
  type VerifiedClaims,
} from "../src/middleware/auth.js";

// zaru ITEM-1835, ITEM-1836, ITEM-1837: the server's authentication fails
// closed.

const CONSUMER_ISSUER = "http://localhost:8180/realms/zaru-consumer";

/** A JWT-shaped bearer; the injected verifier stands in for the key set. */
const BEARER = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwIn0.c2ln";

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(vars)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return fn().finally(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
}

// ── ITEM-1835: BYPASS_AUTH is refused in production and grants no role ────

test("BYPASS_AUTH is refused with NODE_ENV=production or DEPLOYMENT_MODE=saas, and on Workers", () => {
  assert.match(
    bypassAuthRefusal({ BYPASS_AUTH: "true", NODE_ENV: "production" }, "Node.js/24") ?? "",
    /NODE_ENV=production/,
  );
  assert.match(
    bypassAuthRefusal({ BYPASS_AUTH: "true", DEPLOYMENT_MODE: "saas" }, "Node.js/24") ?? "",
    /DEPLOYMENT_MODE=saas/,
  );
  assert.match(
    bypassAuthRefusal({ BYPASS_AUTH: "true" }, "Cloudflare-Workers") ?? "",
    /Workers/,
  );
  assert.equal(bypassAuthRefusal({ BYPASS_AUTH: "true", NODE_ENV: "development" }, "Node.js/24"), undefined);
  assert.equal(bypassAuthRefusal({ NODE_ENV: "production" }, "Cloudflare-Workers"), undefined);
});

test("a production request with BYPASS_AUTH set is refused 500, with no caller", async () => {
  for (const vars of [
    { BYPASS_AUTH: "true", NODE_ENV: "production", DEPLOYMENT_MODE: undefined },
    { BYPASS_AUTH: "true", NODE_ENV: undefined, DEPLOYMENT_MODE: "saas" },
  ]) {
    const result = await withEnv(vars, () =>
      authenticateZaruRequest({ authorization: "Bearer anything", "x-aegis-role": "admin" }, {}),
    );
    assert.ok(!("user" in result), JSON.stringify(vars));
    assert.equal((result as { status: number }).status, 500, JSON.stringify(vars));
  }
});

test("BYPASS_AUTH never takes a role from a header: x-aegis-role grants no operator context", async () => {
  const result = await withEnv(
    { BYPASS_AUTH: "true", NODE_ENV: "development", DEPLOYMENT_MODE: undefined },
    () => authenticateZaruRequest({ authorization: "Bearer anything", "x-aegis-role": "admin" }, {}),
  );
  assert.ok("user" in result);
  assert.equal(result.user.isOperator, false);
  assert.notEqual(result.user.securityContext, "aegis-system-operator");
  assert.equal(result.user.securityContext, "zaru-free");
});

// ── ITEM-1836: the orchestrator's error text never reaches the caller ──────

test("a failed /v1/api-keys/validate is a generic 401, none of the orchestrator's text", async () => {
  const LEAK = 'relation "api_keys" does not exist at /var/lib/aegis/volumes/0b6c';
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: LEAK }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const result = await withEnv(
      { AEGIS_ORCHESTRATOR_URL: `http://127.0.0.1:${port}`, BYPASS_AUTH: undefined },
      () => authenticateZaruRequest({ authorization: "Bearer aegis_some_key" }, {}),
    );
    assert.ok(!("user" in result));
    const refused = result as { status: number; error: string };
    assert.equal(refused.status, 401);
    assert.equal(refused.error, "Invalid API key");
    assert.doesNotMatch(refused.error, /api_keys|volumes|500/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ── ITEM-1837: a first-party token names its client ────────────────────────

async function asJwt(claims: Record<string, unknown>) {
  const verifier = async () => ({ iss: CONSUMER_ISSUER, sub: "person-1", ...claims }) as VerifiedClaims;
  return withEnv({ ZARU_FIRST_PARTY_CLIENTS: "zaru-client,aegis-cli,carbon-forge", BYPASS_AUTH: undefined }, () =>
    authenticateZaruRequest({ authorization: `Bearer ${BEARER}` }, {}, verifier),
  );
}

test("a consumer token with no azp is refused unless its aud names a first-party client", async () => {
  for (const claims of [{ aud: "account" }, {}, { aud: ["account", "evil-client"] }]) {
    const result = await asJwt(claims);
    assert.ok(!("user" in result), JSON.stringify(claims));
    assert.equal((result as { status: number }).status, 401, JSON.stringify(claims));
  }
  const named = await asJwt({ aud: ["account", "aegis-cli"] });
  assert.ok("user" in named, JSON.stringify(named));
});

test("an azp that is not a string is refused", async () => {
  const result = await asJwt({ azp: ["zaru-client"], aud: "account" });
  assert.ok(!("user" in result));
  assert.equal((result as { status: number }).status, 401);
});

test("Zaru Web's, aegis-cli's and carbon-forge's tokens (azp, aud account) are still accepted", async () => {
  for (const azp of ["zaru-client", "aegis-cli", "carbon-forge"]) {
    const result = await asJwt({ azp, aud: "account", scope: "openid profile" });
    assert.ok("user" in result, `${azp}: ${JSON.stringify(result)}`);
  }
  const other = await asJwt({ azp: "some-dcr-client", aud: "account", scope: "openid" });
  assert.ok(!("user" in other));
});
