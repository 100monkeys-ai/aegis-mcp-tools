// The security response headers of the Zaru MCP server (zaru ITEM-1493,
// security pentest s09, 2026-12-22): before them mcp.myzaru.com answered with
// Cloudflare's own headers alone, with no HSTS, no nosniff and nothing to stop
// a site framing it. The header set is the one ask.myzaru.com sends
// (repos/zaru-client lib/security-headers.ts), without that client's
// manifest-src and worker-src, which a JSON API has no use for.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SECURITY_HEADERS,
  applySecurityHeaders,
} from "../src/http/security-headers.js";

const EXPECTED: Readonly<Record<string, string>> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": "frame-ancestors 'none'",
};

test("security headers: HSTS, nosniff, X-Frame-Options DENY, Referrer-Policy and CSP frame-ancestors 'none'", () => {
  const set = Object.fromEntries(
    SECURITY_HEADERS.map(([name, value]) => [name.toLowerCase(), value]),
  );
  assert.deepEqual(set, EXPECTED);
});

test("security headers: every one is added to headers that carry none of them", () => {
  const headers = new Headers({ "Content-Type": "application/json" });
  applySecurityHeaders(headers);
  for (const [name, value] of Object.entries(EXPECTED)) {
    assert.equal(headers.get(name), value, name);
  }
  assert.equal(headers.get("content-type"), "application/json");
});

test("security headers: a header the route set is kept", () => {
  const headers = new Headers({
    "X-Frame-Options": "SAMEORIGIN",
    "Content-Security-Policy": "default-src 'none'",
  });
  applySecurityHeaders(headers);
  assert.equal(headers.get("x-frame-options"), "SAMEORIGIN");
  assert.equal(headers.get("content-security-policy"), "default-src 'none'");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    headers.get("strict-transport-security"),
    "max-age=31536000; includeSubDomains",
  );
});
