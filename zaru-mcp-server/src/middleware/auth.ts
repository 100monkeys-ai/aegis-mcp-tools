import type { NextFunction, Request, Response } from "express";
import {
  createRemoteJWKSet,
  decodeJwt,
  jwtVerify,
  type JWTPayload,
} from "jose";
import { log } from "../logging.js";

export interface ZaruUser {
  userId: string;
  tier: string;
  securityContext: string;
  token: string;
  isOperator: boolean;
  tenantId?: string;
  /**
   * The caller's own tenant, from the JWT's `tenant_id` claim or the API
   * key's tenant. When `tenantId` differs from it, `tenantId` is the team
   * tenant the caller chose (`x-zaru-active-tenant`, validated against the
   * JWT's memberships), and the server's orchestrator calls act in it
   * (Zaru ADR-0085 W3).
   */
  ownTenantId?: string;
  /**
   * Present only while the presented API key holds an operator escalation
   * (Zaru ADR-0050 D5): its end, as the orchestrator's validate answer gave
   * it. `zaru.operator.release` is listed only while it is set (D4).
   */
  operatorEscalation?: { expiresAt: string };
  /**
   * The profile chosen for the presented API key on the API keys page, as
   * the orchestrator's validate answer gives it (Zaru ADR-0071 D3). Set only
   * for a key that has one. A key with none reaches no connection: the server
   * lists it no connection family's tool and forwards no profile (D1, D3).
   */
  keyProfile?: string;
  /**
   * Present when the credential is an MCP client's OAuth token (Zaru
   * ADR-0088 O6): the connection the orchestrator resolved for this call.
   * Like an API key, it acts in the workspace chosen for it in Zaru and
   * reaches a connection only under its profile (`keyProfile`).
   */
  connection?: { id: string; clientName?: string };
}

export interface ZaruRequest extends Request {
  zaruUser?: ZaruUser;
  /**
   * Correlation id populated by `requestIdMiddleware`. Optional in the
   * type because the middleware runs before route handlers but after
   * any pre-app pipeline that might construct a `ZaruRequest`.
   */
  requestId?: string;
}

export type AegisRole = "admin" | "operator" | "readonly";

export type VerifiedClaims = JWTPayload & {
  sub: string;
  zaru_tier?: string;
  aegis_role?: AegisRole;
  tenant_id?: string;
  /**
   * List of team tenant ids the user is a member of. Mirrors the
   * `team_memberships` table populated by the orchestrator's team
   * service. Validated against the `x-zaru-active-tenant` header so
   * a forged cookie cannot elevate a caller into a team they do not
   * belong to.
   */
  team_memberships?: string[];
  azp?: string;
  scope?: string;
};

export type JwtVerifier = (token: string) => Promise<VerifiedClaims>;

// ── API Key Authentication ──────────────────────────────────────────────────

const API_KEY_PREFIX = "aegis_";

export function isApiKey(token: string): boolean {
  return token.startsWith(API_KEY_PREFIX);
}

/**
 * Response shape from the orchestrator's `POST /v1/api-keys/validate` endpoint.
 * Returns the identity associated with the API key.
 *
 * `aegis_role` is in the orchestrator's spelling (`aegis:admin`,
 * `aegis:operator`, `aegis:readonly`). While a key with no stored role holds
 * an operator escalation it is the escalation's role and `operator_escalation`
 * carries the escalation's end (AEGIS ADR-129 D14 and its Update U7).
 */
export interface ApiKeyIdentity {
  user_id: string;
  tenant_id: string | null;
  aegis_role: string | null;
  zaru_tier: string | null;
  scopes: string[];
  operator_escalation?: { expires_at?: unknown } | null;
  /**
   * The profile chosen for the key on the API keys page, or null for none
   * (Zaru ADR-0071 D3). Built against the field name `profile` before the
   * orchestrator's half names it; absent reads as none.
   */
  profile?: string | null;
  /**
   * The workspace the key acts in, chosen by its owner on the API keys page:
   * their own tenant or a team tenant (`t-…`) they are a member of (AEGIS
   * ADR-111's entry of 2026-12-07). Absent for an operator's key and an
   * escalated one, whose tenant is `tenant_id`.
   */
  workspace?: string | null;
}

/**
 * The orchestrator refused the key with a reason the person can act on: its
 * owner is no longer a member of the key's workspace. The reason is passed
 * on unchanged, with the orchestrator's status.
 */
export class ApiKeyRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiKeyRefusal";
  }
}

/**
 * The tenant a key's calls act in: its workspace when the validate answer
 * names one, else its own tenant.
 */
export function keyWorkspaceOf(identity: ApiKeyIdentity): string | undefined {
  const workspace = identity.workspace;
  if (typeof workspace === "string" && workspace.length > 0) return workspace;
  return identity.tenant_id ?? undefined;
}

/** The key's own profile from its validate answer: a non-empty string, else none. */
export function keyProfileOf(identity: ApiKeyIdentity): string | undefined {
  const profile = identity.profile;
  return typeof profile === "string" && profile.length > 0 ? profile : undefined;
}

/**
 * The roles an escalation serves the operator surface for, mapped to the
 * tier `allowedModesFor` reads (`src/prompts/index.ts`).
 */
const ESCALATED_TIERS: ReadonlyMap<string, string> = new Map([
  ["aegis:admin", "admin"],
  ["aegis:operator", "operator"],
]);

/**
 * The operator escalation a validate answer reports, when it is one the
 * server serves (Zaru ADR-0050 D5): an `operator_escalation` whose
 * `expires_at` is later than `now`, with an `aegis_role` of `aegis:admin` or
 * `aegis:operator`. Anything else is no escalation.
 */
export function activeOperatorEscalation(
  identity: ApiKeyIdentity,
  now: number = Date.now(),
): { tier: string; expiresAt: string } | null {
  const expiresAt = identity.operator_escalation?.expires_at;
  if (typeof expiresAt !== "string") return null;
  const end = Date.parse(expiresAt);
  if (!Number.isFinite(end) || end <= now) return null;
  const tier = identity.aegis_role
    ? ESCALATED_TIERS.get(identity.aegis_role)
    : undefined;
  if (!tier) return null;
  return { tier, expiresAt };
}

export type ApiKeyValidator = (token: string) => Promise<ApiKeyIdentity>;

/**
 * Validate an API key against the orchestrator's `/v1/api-keys/validate` endpoint.
 * The orchestrator hashes the key, looks it up in the DB, and returns the owner identity.
 */
export async function validateApiKeyWithOrchestrator(
  token: string,
): Promise<ApiKeyIdentity> {
  const orchestratorUrl =
    process.env.AEGIS_ORCHESTRATOR_URL || "http://localhost:8088";
  const response = await fetch(`${orchestratorUrl}/v1/api-keys/validate`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
  });

  if (!response.ok) {
    if (response.status === 403) {
      const refusal = (await response.json().catch(() => null)) as {
        error?: unknown;
        message?: unknown;
      } | null;
      if (
        refusal?.error === "key_workspace_not_member" &&
        typeof refusal.message === "string"
      ) {
        throw new ApiKeyRefusal(403, refusal.message);
      }
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error("Invalid API key");
    }
    // The orchestrator's text goes to the log, never to the caller, who may
    // be anyone holding a string that starts `aegis_` (zaru ITEM-1836; Zaru
    // ADR-0050 E1: the server tells a generic failure and logs the body).
    log("warn", "api_key.validate.failed", {
      upstream_status: response.status,
      upstream_body: await response.text().catch(() => ""),
    });
    throw new Error("API key validation failed");
  }

  const body = (await response.json()) as ApiKeyIdentity;
  if (!body.user_id) {
    throw new Error("API key validation response missing user_id");
  }
  // aegis_role is null for consumer users (they have zaru_tier instead)

  return body;
}

// ── MCP connections by OAuth (Zaru ADR-0088) ───────────────────────────────

/** The client scope every MCP client connected by OAuth holds. */
export const CONNECTION_SCOPE = "zaru-mcp";

/**
 * The resource this server is: Zaru's MCP endpoint, the `aud` a
 * connection's token must name (RFC 8707, RFC 9728).
 */
export function mcpResource(): string {
  return process.env.ZARU_MCP_RESOURCE || "https://mcp.myzaru.com/mcp/v1";
}

/** Whether verified claims are an MCP connection's token. */
export function isConnectionToken(claims: { scope?: unknown }): boolean {
  return (
    typeof claims.scope === "string" &&
    claims.scope.split(/\s+/).includes(CONNECTION_SCOPE)
  );
}

/** Whether the token's `aud` names `resource`. */
export function audienceNames(aud: unknown, resource: string): boolean {
  if (typeof aud === "string") return aud === resource;
  return Array.isArray(aud) && aud.includes(resource);
}

/** The orchestrator's answer to `POST /v1/mcp-connections/resolve`. */
export interface ConnectionIdentity {
  connection_id: string;
  user_id: string;
  client_id?: string;
  client_name?: string;
  workspace: string;
  profile: string | null;
}

/**
 * The orchestrator refused the connection: `status` 401 (revoked, so the
 * client must sign in again) or 403 with the sentence to pass on.
 */
export class ConnectionRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ConnectionRefusal";
  }
}

export type ConnectionResolver = (token: string) => Promise<ConnectionIdentity>;

/** Resolve the connection a token is on, with the token itself. */
export async function resolveConnectionWithOrchestrator(
  token: string,
): Promise<ConnectionIdentity> {
  const orchestratorUrl =
    process.env.AEGIS_ORCHESTRATOR_URL || "http://localhost:8088";
  const response = await fetch(`${orchestratorUrl}/v1/mcp-connections/resolve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: "{}",
  });
  if (!response.ok) {
    const refusal = (await response.json().catch(() => null)) as {
      error?: unknown;
      message?: unknown;
    } | null;
    if (response.status === 403 && typeof refusal?.message === "string") {
      throw new ConnectionRefusal(403, refusal.message);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ConnectionRefusal(401, "Unauthorized: this connection was revoked; connect again");
    }
    throw new Error(`Connection resolve failed: ${response.status}`);
  }
  const body = (await response.json()) as ConnectionIdentity;
  if (!body.user_id || typeof body.workspace !== "string") {
    throw new Error("Connection resolve response missing user_id or workspace");
  }
  return body;
}

const TOKEN_HEADER = "x-zaru-user-token";

/**
 * Query parameters that would carry a credential. A credential is accepted
 * only in a header: a query string is kept in access logs, proxies and
 * browser history, so a request carrying one of these is refused.
 */
const QUERY_CREDENTIAL_NAMES = ["token", "access_token"] as const;

const QUERY_CREDENTIAL_REFUSAL =
  "Unauthorized: a credential in the query string is refused; send it in the Authorization or x-zaru-user-token header";

const OPERATOR_SECURITY_CONTEXT = "aegis-system-operator";

/**
 * Why BYPASS_AUTH may not be honoured here, if it may not (zaru ITEM-1835,
 * the rule zaru-client's AUTH_BYPASS follows, ITEM-1483): with
 * NODE_ENV=production, with DEPLOYMENT_MODE=saas, and on Cloudflare Workers,
 * where every Worker is a deployment. `undefined` when it is unset or may be
 * honoured (local development and tests).
 */
export function bypassAuthRefusal(
  env: Record<string, string | undefined> = process.env,
  userAgent: string | undefined = (globalThis as { navigator?: { userAgent?: string } })
    .navigator?.userAgent,
): string | undefined {
  if (env.BYPASS_AUTH !== "true") return undefined;
  if (env.NODE_ENV === "production") return "BYPASS_AUTH is refused with NODE_ENV=production";
  if (env.DEPLOYMENT_MODE === "saas") return "BYPASS_AUTH is refused with DEPLOYMENT_MODE=saas";
  if (userAgent === "Cloudflare-Workers") return "BYPASS_AUTH is refused on Cloudflare Workers";
  return undefined;
}

// Derive the trusted Keycloak host from JWKS_URI (strip /realms/... suffix)
const jwksUri =
  process.env.JWKS_URI ||
  "http://localhost:8180/realms/zaru-consumer/protocol/openid-connect/certs";
const keycloakHost = jwksUri.replace(/\/realms\/.*$/, "");

// Issuer URL of the aegis-system Keycloak realm, named here only to refuse
// its tokens. Through this server no credential carries the operator surface
// of its own: an aegis-system JWT presented as a bearer is refused 401, and
// the operator surface is served only while an API key holds an operator
// escalation (Zaru ADR-0050 D5, D6; AEGIS ADR-129 D15). Default mirrors the
// pod-network deployment shape; override via KEYCLOAK_SYSTEM_ISSUER.
const SYSTEM_REALM_ISSUER =
  process.env.KEYCLOAK_SYSTEM_ISSUER ?? `${keycloakHost}/realms/aegis-system`;

function isSystemRealmIssuer(issuer: unknown): boolean {
  return typeof issuer === "string" && issuer === SYSTEM_REALM_ISSUER;
}

/** The `iss` of a JWT-shaped token, read without verification; else undefined. */
function unverifiedIssuer(token: string): unknown {
  try {
    return decodeJwt(token).iss;
  } catch {
    return undefined;
  }
}

const SYSTEM_REALM_REFUSAL =
  "Unauthorized: aegis-system tokens are not accepted; the operator surface is reached only by an operator escalation (zaru.operator.escalate)";

const JWKS_PATH_SUFFIX = "/protocol/openid-connect/certs";

/**
 * The exact set of issuers whose tokens this server verifies, fixed at
 * startup:
 *   - the realm JWKS_URI points at (the consumer realm in production), and
 *   - each exact issuer URL in KEYCLOAK_TRUSTED_ISSUERS (comma-separated),
 *     which is how an enterprise `tenant-{slug}` realm is added.
 * The aegis-system realm is not in it: its tokens are refused (Zaru ADR-0050
 * D6), so it holds no key set.
 * A token whose unverified `iss` is not in this set is refused before any
 * key set is allocated or any request is made. Previously a prefix check
 * let an unauthenticated caller grow an unbounded cache and choose the
 * path of an outbound request to the Keycloak host.
 */
function buildTrustedIssuers(): Map<
  string,
  ReturnType<typeof createRemoteJWKSet>
> {
  if (!jwksUri.endsWith(JWKS_PATH_SUFFIX)) {
    throw new Error(
      `JWKS_URI must end with ${JWKS_PATH_SUFFIX} so its issuer can be derived; got ${jwksUri}`,
    );
  }
  const jwksEndpoints = new Map<string, string>();
  jwksEndpoints.set(jwksUri.slice(0, -JWKS_PATH_SUFFIX.length), jwksUri);
  const extraIssuers = (process.env.KEYCLOAK_TRUSTED_ISSUERS ?? "")
    .split(",")
    .map((issuer) => issuer.trim())
    .filter((issuer) => issuer.length > 0);
  for (const issuer of extraIssuers) {
    if (!jwksEndpoints.has(issuer) && !isSystemRealmIssuer(issuer)) {
      jwksEndpoints.set(issuer, `${issuer}${JWKS_PATH_SUFFIX}`);
    }
  }

  const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
  for (const [issuer, endpoint] of jwksEndpoints) {
    // createRemoteJWKSet makes no request until the first verification.
    keySets.set(issuer, createRemoteJWKSet(new URL(endpoint)));
  }
  return keySets;
}

const jwksByIssuer = buildTrustedIssuers();

// ── Enterprise tenants' and teams' realms (Zaru ADR-0088 Q4) ───────────────

/** The realm-name prefixes of the families trusted for MCP connections. */
const REALM_FAMILY_PREFIXES = ["tenant-", "team-"] as const;

/** A tenant slug: RFC 1123 label, as the orchestrator's `TenantId`. */
const TENANT_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * At most this many family realms' key sets are held; the oldest is dropped.
 * Only a realm whose connection the orchestrator has resolved gets one, so
 * an unauthenticated caller can neither add an entry nor push one out.
 */
const FAMILY_KEY_SET_LIMIT = 256;

const familyKeySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Whether `issuer` is a realm of a family on the consumer realm's Keycloak
 * (`tenant-{slug}`, `team-{slug}`). Unless KEYCLOAK_TRUSTED_ISSUERS names it,
 * its token is accepted only as an MCP connection's.
 */
export function isRealmFamilyIssuer(issuer: unknown): issuer is string {
  if (typeof issuer !== "string") return false;
  const head = `${keycloakHost}/realms/`;
  if (!issuer.startsWith(head)) return false;
  const name = issuer.slice(head.length);
  return REALM_FAMILY_PREFIXES.some(
    (prefix) => name.startsWith(prefix) && TENANT_SLUG.test(name.slice(prefix.length)),
  );
}

/** Whether this server holds a key set for `issuer`, configured or admitted. */
function holdsKeySet(issuer: string): boolean {
  return jwksByIssuer.has(issuer) || familyKeySets.has(issuer);
}

/**
 * Hold a key set for a family realm. Called only once the orchestrator has
 * resolved a connection on a token of that realm, so the realm is real and
 * the token was signed by it.
 */
function admitFamilyIssuer(issuer: string): void {
  if (familyKeySets.has(issuer)) return;
  if (familyKeySets.size >= FAMILY_KEY_SET_LIMIT) {
    const oldest = familyKeySets.keys().next().value;
    if (oldest !== undefined) familyKeySets.delete(oldest);
  }
  // createRemoteJWKSet makes no request until the first verification.
  familyKeySets.set(issuer, createRemoteJWKSet(new URL(`${issuer}${JWKS_PATH_SUFFIX}`)));
}

const FAMILY_CONNECTION_ONLY =
  "Unauthorized: this realm's tokens are accepted only from a connected MCP client";

const NOT_FOR_THIS_RESOURCE = "Unauthorized: the token was not issued for this resource";

// ── Other clients' tokens (Zaru ADR-0088 O3) ───────────────────────────────

/**
 * The consumer realm's own clients (`ZARU_FIRST_PARTY_CLIENTS`). A token of
 * another client is accepted only as an MCP connection's: anonymous
 * registration lets any client obtain a person's token. Empty: any client.
 */
function firstPartyClients(): string[] {
  return (process.env.ZARU_FIRST_PARTY_CLIENTS ?? "")
    .split(",")
    .map((client) => client.trim())
    .filter((client) => client.length > 0);
}

const OTHER_CLIENT_CONNECTION_ONLY =
  "Unauthorized: this client's token is accepted only as a connected MCP client's";

/**
 * Why verified claims may stand only as a connection's, if they may. With
 * ZARU_FIRST_PARTY_CLIENTS set, a token names a first-party client: its
 * `azp` is one of them, or, with no `azp`, its `aud` names one; a token
 * naming none, or with an `azp` that is not a string, is refused (zaru
 * ITEM-1837, as zaru-client's bearer check admits, ITEM-1476). The audience
 * is not otherwise checked: the consumer realm's own clients' tokens carry
 * `aud: account` (aegis-platform-deployment bootstrap-keycloak.sh), so an
 * audience of `zaru-client` would refuse Zaru Web's forwarded token (Zaru
 * ADR-0088 clause 3).
 */
function connectionOnlyReason(claims: VerifiedClaims): string | undefined {
  // A realm named in KEYCLOAK_TRUSTED_ISSUERS keeps every token's path.
  if (isRealmFamilyIssuer(claims.iss) && !jwksByIssuer.has(claims.iss)) {
    return FAMILY_CONNECTION_ONLY;
  }
  const own = firstPartyClients();
  if (own.length === 0) return undefined;
  const azp: unknown = claims.azp;
  if (azp === undefined) {
    return own.some((client) => audienceNames(claims.aud, client))
      ? undefined
      : OTHER_CLIENT_CONNECTION_ONLY;
  }
  if (typeof azp !== "string" || !own.includes(azp)) {
    return OTHER_CLIENT_CONNECTION_ONLY;
  }
  return undefined;
}

/** The issuers this server trusts, the consumer realm's first. */
export function trustedIssuers(): string[] {
  return [...jwksByIssuer.keys()];
}

/** Number of remote JWKS key sets this process holds. */
export function jwksKeySetCount(): number {
  return jwksByIssuer.size;
}

export function normalizeTier(rawTier?: string): string {
  const tier = (rawTier ?? "free").trim().toLowerCase();

  if (tier === "zaru-free" || tier === "free") {
    return "free";
  }

  if (tier === "zaru-pro" || tier === "pro") {
    return "pro";
  }

  if (tier === "zaru-business" || tier === "business") {
    return "business";
  }

  if (tier === "zaru-enterprise" || tier === "enterprise") {
    return "enterprise";
  }

  return "free";
}

export function mapTierToSecurityContext(rawTier?: string): string {
  return `zaru-${normalizeTier(rawTier)}`;
}

export async function verifyJwtWithJwks(
  token: string,
): Promise<VerifiedClaims> {
  // Decode without verification to extract the issuer for JWKS routing
  const unverified = decodeJwt(token);
  if (!unverified.iss) {
    throw new Error("Token missing iss claim");
  }

  // A family realm's key set is held only once its connection was resolved
  // (authenticateZaruRequest); this never allocates one.
  const jwks = jwksByIssuer.get(unverified.iss) ?? familyKeySets.get(unverified.iss);
  if (!jwks) {
    throw new Error("Untrusted issuer");
  }
  const { payload } = await jwtVerify(token, jwks, {
    algorithms: ["RS256"],
    issuer: unverified.iss,
  });

  if (!payload.sub || typeof payload.sub !== "string") {
    throw new Error("Token missing sub claim");
  }

  return payload as VerifiedClaims;
}

function extractBearerToken(header?: string): string | undefined {
  if (!header) return undefined;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1];
}

/** The request's headers, as Node and Express present them (lowercased names). */
export type ZaruRequestHeaders = Record<string, string | string[] | undefined>;

/** The outcome of authenticating one request: a caller, or the refusal to send. */
export type ZaruAuthResult =
  | { user: ZaruUser }
  | { status: number; error: string };

/**
 * Resolve the caller of one request from its headers: the
 * `x-zaru-user-token` header, else `Authorization: Bearer`. The query string
 * is read only to refuse a credential sent in it. Shared by the Express
 * middleware below and the Workers fetch handler (`src/worker.ts`), so both
 * entrypoints authenticate identically.
 */
export async function authenticateZaruRequest(
  headers: ZaruRequestHeaders,
  query: Record<string, unknown>,
  verifier: JwtVerifier = verifyJwtWithJwks,
  apiKeyValidator: ApiKeyValidator = validateApiKeyWithOrchestrator,
  connectionResolver: ConnectionResolver = resolveConnectionWithOrchestrator,
): Promise<ZaruAuthResult> {
  let user: ZaruUser;
  if (QUERY_CREDENTIAL_NAMES.some((name) => query?.[name] !== undefined)) {
    return { status: 401, error: QUERY_CREDENTIAL_REFUSAL };
  }
  const rawToken =
    (headers[TOKEN_HEADER] as string | undefined) ??
    extractBearerToken(headers.authorization as string | undefined);

  if (!rawToken) {
    return {
      status: 401,
      error: `Unauthorized: Missing ${TOKEN_HEADER} or Authorization header`,
    };
  }

  if (process.env.BYPASS_AUTH === "true") {
    // Local development only (zaru ITEM-1835, as zaru-client's AUTH_BYPASS,
    // ITEM-1483): refused in production, and it serves the consumer context
    // only. No header grants a role; the operator surface is reached only by
    // an escalation (Zaru ADR-0050 D5, D6).
    const refusal = bypassAuthRefusal();
    if (refusal !== undefined) {
      log("error", "auth.bypass.refused", { reason: refusal });
      return { status: 500, error: "Internal Server Error: authentication is misconfigured" };
    }
    const tier = normalizeTier(
      (headers["x-zaru-tier"] as string | undefined) ?? "free",
    );
    user = {
      userId:
        (headers["x-zaru-user-id"] as string | undefined) ??
        "bypass-user",
      tier,
      securityContext: mapTierToSecurityContext(tier),
      token: rawToken,
      isOperator: false,
    };
    return { user };
  }

  // API key authentication: tokens with `aegis_` prefix are API keys,
  // validated against the orchestrator instead of Keycloak JWKS.
  //
  // The operator context is served only while the orchestrator reports an
  // active operator escalation for the key (Zaru ADR-0050 D5). A key's stored
  // aegis_role grants nothing here: such a key is served the consumer context
  // like any other (D6; AEGIS ADR-129 D15).
  if (isApiKey(rawToken)) {
    try {
      const identity = await apiKeyValidator(rawToken);
      const escalation = activeOperatorEscalation(identity);
      const keyProfile = keyProfileOf(identity);
      if (escalation) {
        user = {
          userId: identity.user_id,
          tier: escalation.tier,
          securityContext: OPERATOR_SECURITY_CONTEXT,
          token: rawToken,
          isOperator: true,
          tenantId: identity.tenant_id ?? undefined,
          ownTenantId: identity.tenant_id ?? undefined,
          operatorEscalation: { expiresAt: escalation.expiresAt },
          ...(keyProfile !== undefined ? { keyProfile } : {}),
        };
        return { user };
      }
      const tier = identity.zaru_tier ?? "free";
      user = {
        userId: identity.user_id,
        tier,
        securityContext: `zaru-${tier}`,
        token: rawToken,
        isOperator: false,
        tenantId: keyWorkspaceOf(identity),
        ownTenantId: identity.tenant_id ?? undefined,
        ...(keyProfile !== undefined ? { keyProfile } : {}),
      };
      return { user };
    } catch (error) {
      if (error instanceof ApiKeyRefusal) {
        return { status: error.status, error: error.message };
      }
      if (!(error instanceof Error && error.message === "Invalid API key")) {
        log("warn", "api_key.refused", {
          error: error instanceof Error ? error : { message: String(error) },
        });
      }
      return { status: 401, error: "Invalid API key" };
    }
  }

  // An aegis-system JWT is refused before any verification or key fetch:
  // no credential carries the operator surface of its own (Zaru ADR-0050 D6).
  if (isSystemRealmIssuer(unverifiedIssuer(rawToken))) {
    return { status: 401, error: SYSTEM_REALM_REFUSAL };
  }

  // A token of a tenant-* or team-* realm whose key set this server does not
  // hold yet (Zaru ADR-0088 Q4). Such a token is accepted only as an MCP
  // connection's, so the orchestrator resolves its connection, verifying it
  // against the realm, before this server allocates a key set or sends
  // Keycloak any request. An unsigned token of a made-up realm thus costs
  // no cache entry and no fetch here, and cannot push out a real realm's
  // key set. Its claims are read unverified only to refuse it early; every
  // check is made again on the verified claims below.
  let resolved: ConnectionIdentity | undefined;
  const issuer = unverifiedIssuer(rawToken);
  if (isRealmFamilyIssuer(issuer) && !holdsKeySet(issuer)) {
    const unverified = decodeJwt(rawToken);
    if (!isConnectionToken({ scope: unverified.scope })) {
      return { status: 401, error: FAMILY_CONNECTION_ONLY };
    }
    if (!audienceNames(unverified.aud, mcpResource())) {
      return { status: 401, error: NOT_FOR_THIS_RESOURCE };
    }
    try {
      resolved = await connectionResolver(rawToken);
    } catch (error) {
      if (error instanceof ConnectionRefusal) {
        return { status: error.status, error: error.message };
      }
      const message = error instanceof Error ? error.message : "Invalid token";
      return { status: 401, error: message };
    }
    admitFamilyIssuer(issuer);
  }

  // JWT authentication: validate via Keycloak JWKS
  try {
    const claims = await verifier(rawToken);

    // An MCP client's OAuth token (Zaru ADR-0088 O4, O6): bound to this
    // resource by its audience, and resolved on every call to the
    // connection's workspace and profile, which the person chose in Zaru.
    if (!isConnectionToken(claims)) {
      const reason = connectionOnlyReason(claims);
      if (reason !== undefined) return { status: 401, error: reason };
    }
    if (isConnectionToken(claims)) {
      if (!audienceNames(claims.aud, mcpResource())) {
        return { status: 401, error: NOT_FOR_THIS_RESOURCE };
      }
      const connection = resolved ?? (await connectionResolver(rawToken));
      const tier = normalizeTier(claims.zaru_tier);
      const profile =
        typeof connection.profile === "string" && connection.profile.length > 0
          ? connection.profile
          : undefined;
      user = {
        userId: claims.sub,
        tier,
        securityContext: mapTierToSecurityContext(tier),
        token: rawToken,
        isOperator: false,
        tenantId: connection.workspace,
        ownTenantId: claims.tenant_id ?? undefined,
        connection: {
          id: connection.connection_id,
          ...(connection.client_name ? { clientName: connection.client_name } : {}),
        },
        ...(profile !== undefined ? { keyProfile: profile } : {}),
      };
      return { user };
    }

    const jwtTenantId = claims.tenant_id ?? undefined;
    const activeTenantHeader = headers["x-zaru-active-tenant"] as
      | string
      | undefined;

    // Build the caller's allowed-tenant set from the verified JWT:
    //   { personal tenant } ∪ team_memberships[]
    // The active-tenant cookie is user-writable, so we must validate
    // any value it carries against this server-trusted set. A missing
    // header means "use my personal tenant" and is always permitted.
    const allowedTenants = new Set<string>();
    if (jwtTenantId) {
      allowedTenants.add(jwtTenantId);
    }
    if (Array.isArray(claims.team_memberships)) {
      for (const t of claims.team_memberships) {
        if (typeof t === "string" && t.length > 0) {
          allowedTenants.add(t);
        }
      }
    }

    let tenantId: string | undefined;
    if (activeTenantHeader && activeTenantHeader.length > 0) {
      if (!allowedTenants.has(activeTenantHeader)) {
        return {
          status: 403,
          error:
            "Forbidden: x-zaru-active-tenant is not a tenant the caller is a member of",
        };
      }
      tenantId = activeTenantHeader;
    } else {
      tenantId = jwtTenantId;
    }

    // A JWT never carries the operator surface (Zaru ADR-0050 D6): an
    // `aegis_role` claim on any token this server verifies is ignored and
    // the caller is served its tier.
    const tier = normalizeTier(claims.zaru_tier);
    user = {
      userId: claims.sub,
      tier,
      securityContext: mapTierToSecurityContext(tier),
      token: rawToken,
      isOperator: false,
      tenantId,
      ownTenantId: jwtTenantId,
    };

    return { user };
  } catch (error) {
    if (error instanceof ConnectionRefusal) {
      return { status: error.status, error: error.message };
    }
    const message = error instanceof Error ? error.message : "Invalid token";
    const status = message.startsWith("Unsupported zaru_tier") ? 403 : 401;
    return { status, error: message };
  }
}

export function createZaruAuthMiddleware(
  verifier: JwtVerifier = verifyJwtWithJwks,
  apiKeyValidator: ApiKeyValidator = validateApiKeyWithOrchestrator,
  connectionResolver: ConnectionResolver = resolveConnectionWithOrchestrator,
) {
  return async (req: ZaruRequest, res: Response, next: NextFunction) => {
    const result = await authenticateZaruRequest(
      req.headers,
      req.query,
      verifier,
      apiKeyValidator,
      connectionResolver,
    );
    if ("user" in result) {
      req.zaruUser = result.user;
      next();
      return;
    }
    if (result.status === 401) {
      res.setHeader("WWW-Authenticate", wwwAuthenticate());
    }
    res.status(result.status).json({ error: result.error });
  };
}

export const zaruAuthMiddleware = createZaruAuthMiddleware();

/** The path of this resource's metadata, the RFC 9728 path-inserted form. */
export function protectedResourceMetadataUrl(resource: string = mcpResource()): string {
  const url = new URL(resource);
  const path = url.pathname === "/" ? "" : url.pathname;
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

/** RFC 9728 protected-resource metadata for this server (Zaru ADR-0088 O2). */
export function protectedResourceMetadata(): Record<string, unknown> {
  return {
    resource: mcpResource(),
    resource_name: "Zaru",
    authorization_servers: trustedIssuers(),
    bearer_methods_supported: ["header"],
    scopes_supported: [CONNECTION_SCOPE, "offline_access"],
  };
}

/** The challenge every 401 on the MCP endpoint carries (Zaru ADR-0088 O2). */
export function wwwAuthenticate(): string {
  return `Bearer realm="Zaru MCP", resource_metadata="${protectedResourceMetadataUrl()}", scope="${CONNECTION_SCOPE} offline_access"`;
}
