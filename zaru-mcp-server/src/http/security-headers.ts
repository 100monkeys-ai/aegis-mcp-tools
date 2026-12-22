// The security response headers of the Zaru MCP server (zaru ITEM-1493,
// security pentest s09, 2026-12-22). Before them mcp.myzaru.com answered with
// Cloudflare's own headers alone: no Strict-Transport-Security, so a first
// visit could be downgraded to plain HTTP; no nosniff; and nothing to stop a
// site framing a response. The set is the one ask.myzaru.com sends
// (repos/zaru-client lib/security-headers.ts) and api.myzaru.com's Caddy site
// adds, less the client's manifest-src and worker-src: this server answers
// JSON and an event stream, never a page.
//
// src/worker.ts adds them to every response it answers, errors included.

export const SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["Strict-Transport-Security", "max-age=31536000; includeSubDomains"],
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Content-Security-Policy", "frame-ancestors 'none'"],
];

/** Sets each security header `headers` does not already carry: a header the route set is kept. */
export function applySecurityHeaders(headers: Headers): void {
  for (const [name, value] of SECURITY_HEADERS) {
    if (!headers.has(name)) headers.set(name, value);
  }
}
