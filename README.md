# Zaru MCP Server

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/myzaru-com-guides-one-endpoint-for-every-tool-9112c383/badge.svg)](https://www.tensorblock.co/mcp/servers/myzaru-com-guides-one-endpoint-for-every-tool-9112c383)

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)

An MCP-compliant gateway that proxies tool calls to the AEGIS orchestrator
via SEAL (Signed Envelope Attestation Layer) envelope signing. Also hosts
the canonical Zaru system prompts delivered through the `zaru.init` and
`zaru.mode` client-side tools.

Written in TypeScript. Runs on Node.js with Express.

## How It Works

The server does not implement individual tools. It discovers the tool
catalog from the AEGIS orchestrator and re-exposes it over standard MCP
transports. Every tool invocation is wrapped in a SEAL envelope --
cryptographically signed with an Ed25519 session key and authenticated
against the orchestrator's attestation endpoint.

Two tools are handled locally (never forwarded to AEGIS):

- **`zaru.init`** -- Activate the Zaru persona. Returns a system prompt
  and available tool list for a given conversation mode (`chat`, `agentic`,
  `workflow`, `execute`, `operator`). Defaults to `chat`.
- **`zaru.mode`** -- Switch conversation mode. Returns the updated system
  prompt and tool scope for the target mode.

## Architecture

```text
MCP Client ──► Zaru MCP Server ──► AEGIS Orchestrator
               (this repo)         (SEAL attestation + tool registry)
```

- **StreamableHTTP transport** (primary) -- `POST /mcp/v1`, `GET /mcp/v1`,
  `DELETE /mcp/v1`
- **SSE transport** (legacy) -- `GET /mcp/v1/sse`, `POST /mcp/v1/messages`
- **Execution event proxy** -- `GET /proxy/v1/executions/:executionId/stream`
  (SSE passthrough for the Zaru Glass Laboratory UI)
- **Health check** -- `GET /health`

### Authentication

Requests must include a token via `Authorization: Bearer <token>`,
`x-zaru-user-token` header, or `token` query parameter.

Two authentication methods are supported:

| Method | Token format | Validation |
| --- | --- | --- |
| Keycloak JWT | Standard JWT | Verified against Keycloak JWKS; multi-realm |
| AEGIS API key | `aegis_` prefix | Validated via orchestrator API key EP |

### SEAL Protocol Flow

1. **Attestation** -- The server creates an Ed25519 key pair, sends the
   public key to `POST /v1/seal/attest` on the orchestrator, and receives
   a `security_token`.
2. **Envelope signing** -- Each `tools/call` request is wrapped in a SEAL
   envelope containing the JSON-RPC payload, security token, timestamp,
   and Ed25519 signature.
3. **Invocation** -- The signed envelope is sent to `POST /v1/seal/invoke`
   on the orchestrator.
4. **Session management** -- Sessions are cached per user and automatically
   re-attested on expiry or rejection.

## Connecting from External MCP Clients

### Claude Code

```bash
claude mcp add zaru --transport http https://mcp.myzaru.com/mcp/v1 \
  --header "Authorization: Bearer YOUR_API_KEY"
```

### Full setup guide

<https://docs.100monkeys.ai/docs/zaru/mcp-client-setup>

## Development

```bash
cd zaru-mcp-server
npm install
npm run build   # compile TypeScript
npm test        # run test suite
```

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Server listen port |
| `AEGIS_ORCHESTRATOR_URL` | `localhost:8088` | Orchestrator base URL |
| `JWKS_URI` | _(see below)_ | Keycloak JWKS endpoint |
| `AEGIS_TOOL_DISCOVERY_URL` | _(auto)_ | Tool discovery override |
| `AEGIS_TOOL_CACHE_TTL_MS` | `5000` | Tool list cache TTL (ms) |
| `BYPASS_AUTH` | _(unset)_ | `true` to skip auth (dev) |
| `ZARU_CLIENT_URL` | `http://zaru-client:3000` | URL by which zaru-mcp-server reaches zaru-client over the in-pod network for Zaru User Memory read/write |

`JWKS_URI` defaults to
`http://localhost:8180/realms/zaru-consumer/protocol/openid-connect/certs`.
`AEGIS_TOOL_DISCOVERY_URL` defaults to
`<AEGIS_ORCHESTRATOR_URL>/v1/seal/tools`.

## Running on Cloudflare Workers

Beside the Express server the container runs (`src/index.ts`), the server has a
Cloudflare Workers entrypoint, `zaru-mcp-server/src/worker.ts`, a fetch handler
built from the same modules: the same authentication
(`authenticateZaruRequest`), the same tool wiring (`createMcpServerForUser`)
and the same route constants (`src/http/routes.ts`). It serves:

| Route | On the Worker |
| --- | --- |
| `GET /health` | `{"status":"ok"}` |
| `POST /mcp/v1` | Streamable HTTP, stateless, through the SDK's Web-standard transport |
| `GET`, `DELETE /mcp/v1` | 405 and a no-op, as the container answers |
| `GET /proxy/v1/executions/:executionId/stream` | The orchestrator's event stream, passed through as the response body |

The legacy SSE transport (`/mcp/v1/sse`, `/mcp/v1/messages`) is not served on
Workers: its sessions live in one process's memory, and a Worker's requests can
land in different isolates.

The waiting tools (every tool whose name ends in `.wait`, such as
`aegis.task.wait` and `aegis.workflow.wait`) wait at most 45 seconds per call
on the Worker, whatever `timeout_seconds` asks, because an MCP client gives up
on a tool call after about a minute; a smaller `timeout_seconds` is honoured.
An execution still running at that bound comes back as an ordinary tool result
with `still_running: true`, its status, its iteration count or state, the
seconds waited, and the sentence that repeating the same call continues the
wait. The container's entrypoints keep the orchestrator's own wait.

`wrangler.jsonc` declares two environments on workers.dev, `staging` and
`production` (Workers `zaru-mcp-server-staging` and
`zaru-mcp-server-production`), with `nodejs_compat` (SEAL signs with
`node:crypto` Ed25519), observability on and placement in `gcp:us-central1`.
There is no route yet. The vars are the container's environment names,
unchanged; each pod-local URL is the service's public URL instead, since a
Worker cannot resolve pod names:

| Var | Value on Workers |
| --- | --- |
| `AEGIS_ORCHESTRATOR_URL` | `https://api.myzaru.com` |
| `ZARU_CLIENT_URL` | `https://ask.myzaru.com` |
| `JWKS_URI` | `https://auth.myzaru.com/realms/zaru-consumer/protocol/openid-connect/certs` |
| `EXPECTED_AUDIENCE` | `zaru-client` |
| `LOG_LEVEL` | `info` |

The server reads no secret. A secret added later is put with
`npx wrangler secret put <NAME> --env <environment>` and never committed.

```bash
cd zaru-mcp-server
npm run worker:typecheck   # the runtime types from `wrangler types`, then tsc
npm run worker:test        # the Worker in workerd (wrangler's local dev server), upstreams stubbed
npm run worker:dry-run     # bundle both environments; needs no Cloudflare token
```

CI runs all three (`.github/workflows/ci.yml`, job `Worker`). After CI passes
on a push to `main`, `.github/workflows/deploy.yml` deploys staging, checks its
`/health`, then deploys production, with the repository secret
`CLOUDFLARE_API_TOKEN`.

## Repository Structure

```text
aegis-mcp-tools/
├── .github/
│   └── workflows/
│       ├── ci.yml
│       ├── docker-publish.yml
│       ├── npm-publish.yml
│       └── security.yml
├── zaru-mcp-server/
│   ├── src/
│   │   ├── index.ts                  # Express server entry point
│   │   ├── mcp/
│   │   │   ├── index.ts              # JSON-RPC request handler
│   │   │   ├── orchestrator-client.ts # SEAL attestation + tool proxy client
│   │   │   ├── seal.ts               # Ed25519 key pair and envelope signing
│   │   │   ├── sse.ts                # SSE transport (legacy)
│   │   │   ├── streamable-http.ts    # StreamableHTTP transport (primary)
│   │   │   └── types.ts              # Shared type definitions
│   │   ├── middleware/
│   │   │   └── auth.ts               # JWT + API key authentication
│   │   └── prompts/
│   │       └── index.ts              # Zaru system prompts
│   ├── test/
│   │   ├── auth.test.ts
│   │   ├── normalize-tool-result.test.ts
│   │   ├── orchestrator-client.test.ts
│   │   ├── proxy-stream.test.ts
│   │   └── seal.test.ts
│   ├── package.json
│   ├── package-lock.json
│   └── tsconfig.json
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── LICENSE
├── SECURITY.md
└── README.md
```

## License

AGPL-3.0 -- See [LICENSE](LICENSE) for details.

## Links

- [AEGIS Orchestrator](https://github.com/100monkeys-ai/aegis-orchestrator)
- [Documentation](https://docs.100monkeys.ai)
- [Zaru](https://myzaru.com)
- [MCP Specification](https://modelcontextprotocol.io)
