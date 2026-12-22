import { createHash } from "crypto";
import type { ZaruUser } from "../middleware/auth.js";
import {
  buildSealEnvelope,
  createSessionId,
  createSessionKeyPair,
  type ZaruSealSession,
} from "./seal.js";
import type { AegisToolDefinition, JsonRpcRequest } from "./types.js";
import { log, logInfo } from "../logging.js";

const LOG_TOOL_ARGS = process.env.LOG_TOOL_ARGS === "true";

type FetchLike = typeof fetch;

interface AttestationResponse {
  security_token: string;
  expires_at?: string;
}

interface ToolDiscoveryCacheEntry {
  tools: AegisToolDefinition[];
  expiresAt: number;
}

export interface OrchestratorClientOptions {
  baseUrl?: string;
  toolDiscoveryUrl?: string;
  fetchImpl?: FetchLike;
  cacheTtlMs?: number;
  /**
   * The longest, in seconds, one call of a wait tool (a name ending in
   * ".wait") asks the orchestrator to block. Left out, there is no ceiling.
   * The Worker's entrypoint (src/worker.ts) passes WAIT_CEILING_SECONDS and
   * nothing else does, so the container's Express and SSE entrypoints keep
   * the orchestrator's own wait.
   */
  waitCeilingSeconds?: number | null;
}

/**
 * The wait ceiling on the Worker. An MCP client gives up on a tool call after
 * about a minute (Claude Code's ended a 240-second `aegis.task.wait` as "The
 * operation timed out" in under 75 seconds while 40-, 45- and 50-second calls
 * answered; AEGIS known-defects-4), and the orchestrator's waits block for up
 * to their own defaults of 300 seconds or more. 45 seconds answers inside
 * that limit; a caller continues by repeating the call.
 */
export const WAIT_CEILING_SECONDS = 45;

/** How long the read of a chosen profile may take before it is given up. */
const PROFILE_READ_TIMEOUT_MS = 10_000;

/** A chosen profile as the model is taught it (AEGIS ADR-140 D12). */
export interface ChosenProfileAnswer {
  name: string;
  notes_workspace: string | null;
  instructions: string | null;
}

export function isWaitTool(name: string): boolean {
  return name.endsWith(".wait");
}

/**
 * The arguments a wait tool's call is forwarded with under `ceiling`, and the
 * seconds the orchestrator is asked to wait. A `timeout_seconds` the
 * orchestrator would read (a whole number, `as_u64`) at or under the ceiling
 * is honoured; anything else, absent included, becomes the ceiling, since the
 * orchestrator would otherwise wait its own default.
 */
export function boundWaitArguments(
  args: Record<string, unknown>,
  ceiling: number,
): { args: Record<string, unknown>; waitSeconds: number } {
  const requested = args.timeout_seconds;
  if (
    typeof requested === "number" &&
    Number.isInteger(requested) &&
    requested >= 0 &&
    requested <= ceiling
  ) {
    return { args, waitSeconds: requested };
  }
  return { args: { ...args, timeout_seconds: ceiling }, waitSeconds: ceiling };
}

/** The orchestrator's wait answer as an object, from either form it takes. */
function readWaitAnswer(result: unknown): Record<string, unknown> | null {
  if (!result || typeof result !== "object") return null;
  const record = result as Record<string, unknown>;
  if (!Array.isArray(record.content)) return record;
  const first = record.content[0] as { type?: unknown; text?: unknown };
  if (record.content.length !== 1 || first?.type !== "text") return null;
  if (typeof first.text !== "string") return null;
  const parsed = tryParseJson(first.text);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/**
 * When the orchestrator's wait ended at its timeout with the execution still
 * running, the tool result that says so and how to continue; otherwise null,
 * and the orchestrator's result goes back unchanged.
 */
export function stillRunningResult(
  toolName: string,
  result: unknown,
  waitSeconds: number,
): unknown | null {
  const answer = readWaitAnswer(result);
  if (!answer || answer.timed_out !== true) return null;
  const executionId = answer.execution_id;
  const status = typeof answer.status === "string" ? answer.status : "running";
  const progress =
    typeof answer.iteration_count === "number"
      ? `, iteration count ${answer.iteration_count}`
      : typeof answer.current_state === "string"
        ? `, in state ${answer.current_state}`
        : "";
  const body: Record<string, unknown> = {
    tool: toolName,
    execution_id: executionId,
    status,
    ...(answer.iteration_count !== undefined
      ? { iteration_count: answer.iteration_count }
      : {}),
    ...(answer.current_state !== undefined
      ? { current_state: answer.current_state }
      : {}),
    still_running: true,
    timed_out: true,
    waited_seconds: waitSeconds,
    message:
      `Execution ${String(executionId)} is still ${status} after ${waitSeconds}s${progress}. ` +
      `The run keeps going on its own; read it again when the person asks, or at once when the call that started it said to read it until it ends, as aegis.workflow.create's answer does.`,
  };
  return {
    content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
    isError: false,
  };
}

function describeWaitCeiling(
  tool: AegisToolDefinition,
  ceiling: number,
): AegisToolDefinition {
  const sentence =
    `On this server one call waits at most ${ceiling} seconds, whatever timeout_seconds asks: ` +
    `if the execution is still running then, the result says so; the run keeps going on its own, so ` +
    `read it again when the person asks, or at once when the call that started it said to read it until it ends, as aegis.workflow.create's answer does.`;
  return {
    ...tool,
    description: tool.description ? `${tool.description} ${sentence}` : sentence,
  };
}

function normalizeBaseUrl(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function resolveUrl(baseUrl: string, path: string): string {
  return `${normalizeBaseUrl(baseUrl)}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * The `_meta` key of a `tools/list` answer naming each chosen context whose
 * tools could not be listed for the request (AEGIS ADR-137 R6, R8). A
 * listing that silently lacks a chosen server's tools reads to the companion
 * as a server that is not connected; this says why they are absent.
 */
export const UNLISTED_META_KEY = "myzaru.com/unlisted";

/**
 * One chosen context whose tools could not be listed: its server and
 * binding, or the profile chosen, with the refusal's code and caller-facing
 * sentence.
 */
export interface UnlistedContext {
  server?: string;
  binding_id?: string;
  profile?: string;
  code: string;
  message: string;
  /** The wait the server asked for (a 429's `Retry-After`), in seconds. */
  retry_after_seconds?: number;
}

/**
 * The `_meta` key of a `tools/list` answer naming each chosen own server
 * whose tools are offered from its last good listing, because listing it
 * now failed or it asked to wait (arc own-servers-antifragile (b); AEGIS
 * ADR-137 R6, R8): told with that listing's age and why, never passed off
 * as a fresh listing.
 */
export const STALE_META_KEY = "myzaru.com/stale";

/** One own server offered from its last good listing, and why. */
export interface StaleContext {
  server: string;
  binding_id?: string;
  listed_at?: string;
  age_seconds: number;
  code: string;
  message: string;
  retry_after_seconds?: number;
}

/**
 * A conversation's context listing: the tools, what could not be listed,
 * and what is offered from an earlier listing.
 */
export interface ContextToolListing {
  tools: AegisToolDefinition[];
  unlisted: UnlistedContext[];
  stale: StaleContext[];
}

function waitOf(value: unknown): { retry_after_seconds?: number } {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? { retry_after_seconds: Math.round(value) }
    : {};
}

/**
 * The `stale` entries of a context-tools answer: each with a string
 * `server`, `code` and `message` and a numeric `age_seconds`; an entry of
 * another shape is dropped.
 */
function staleOf(payload: unknown): StaleContext[] {
  if (!payload || typeof payload !== "object") return [];
  const entries = (payload as Record<string, unknown>).stale;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry): StaleContext[] => {
    if (!entry || typeof entry !== "object") return [];
    const { server, binding_id, listed_at, age_seconds, code, message, retry_after_seconds } =
      entry as Record<string, unknown>;
    if (
      typeof server !== "string" ||
      typeof code !== "string" ||
      typeof message !== "string" ||
      typeof age_seconds !== "number"
    ) {
      return [];
    }
    return [
      {
        server,
        ...(typeof binding_id === "string" ? { binding_id } : {}),
        ...(typeof listed_at === "string" ? { listed_at } : {}),
        age_seconds,
        code,
        message,
        ...waitOf(retry_after_seconds),
      },
    ];
  });
}

/**
 * The `unlisted` entries of a context-tools answer (aegis-orchestrator
 * `POST /v1/seal/context-tools`): each `{server, binding_id, code, message}`
 * with string members; an entry of another shape is dropped.
 */
function unlistedOf(payload: unknown): UnlistedContext[] {
  if (!payload || typeof payload !== "object") return [];
  const entries = (payload as Record<string, unknown>).unlisted;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { server, binding_id, code, message, retry_after_seconds } = entry as Record<
      string,
      unknown
    >;
    if (typeof server !== "string" || typeof code !== "string" || typeof message !== "string") {
      return [];
    }
    return [
      {
        server,
        ...(typeof binding_id === "string" ? { binding_id } : {}),
        code,
        message,
        ...waitOf(retry_after_seconds),
      },
    ];
  });
}

/**
 * Each chosen binding of `choice` (or its profile) as unlisted by `error`,
 * the context listing having failed whole: an orchestrator refusal is told
 * as the relay rule tells it, any other failure as the generic listing
 * failure.
 */
export function unlistedByFailure(
  choice: { contexts: Record<string, string | string[] | null> } | { profile: string },
  error: unknown,
): UnlistedContext[] {
  const relayed =
    error instanceof OrchestratorInvokeError
      ? relayFailure(error.route, error.status, error.body, error.retryAfter)
      : { code: INVOKE_FAILED_CODE, message: "AEGIS context listing failed: no answer" };
  const reason = {
    code: relayed.code,
    message: relayed.message,
    ...(error instanceof OrchestratorInvokeError && error.retryAfter !== null
      ? waitOf(Number(error.retryAfter))
      : {}),
  };
  if ("profile" in choice) return [{ profile: choice.profile, ...reason }];
  return Object.entries(choice.contexts).flatMap(([server, chosen]) => {
    const bindings = typeof chosen === "string" ? [chosen] : Array.isArray(chosen) ? chosen : [];
    return bindings.map((binding_id) => ({ server, binding_id, ...reason }));
  });
}

function normalizeToolList(payload: unknown): AegisToolDefinition[] {
  if (Array.isArray(payload)) {
    return payload as AegisToolDefinition[];
  }

  if (!payload || typeof payload !== "object") {
    throw new Error("Tool discovery response was not an object");
  }

  const objectPayload = payload as Record<string, unknown>;
  if (Array.isArray(objectPayload.tools)) {
    return objectPayload.tools as AegisToolDefinition[];
  }

  if (
    objectPayload.result &&
    typeof objectPayload.result === "object" &&
    Array.isArray((objectPayload.result as Record<string, unknown>).tools)
  ) {
    return (objectPayload.result as Record<string, unknown>)
      .tools as AegisToolDefinition[];
  }

  throw new Error("Tool discovery response did not contain a tools array");
}

/** The orchestrator route an answer came from. */
export type AegisRoute = "invoke" | "attest" | "discovery";

/** The generic failure's words per route, followed by the HTTP status. */
const GENERIC_FAILURE: Record<AegisRoute, string> = {
  invoke: "AEGIS invoke failed",
  attest: "AEGIS attestation failed",
  discovery: "AEGIS tool discovery failed",
};

/**
 * Thrown by `invokeJsonRpc` (and by `createSession`, route `attest`) when the
 * orchestrator answers a non-success status. Carries the raw upstream
 * `status`, the (parsed when JSON, otherwise raw) `body` and the
 * `Retry-After` header, so `invokeTool` can classify the answer by
 * `relayFailure` and log it without re-parsing the message. The message
 * never holds the body.
 */
export class OrchestratorInvokeError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly route: AegisRoute;
  readonly retryAfter: string | null;
  constructor(
    status: number,
    body: unknown,
    options: { route?: AegisRoute; retryAfter?: string | null } = {},
  ) {
    const route = options.route ?? "invoke";
    super(`${GENERIC_FAILURE[route]}: ${status}`);
    this.name = "OrchestratorInvokeError";
    this.status = status;
    this.body = body;
    this.route = route;
    this.retryAfter = options.retryAfter ?? null;
  }
}

/**
 * AEGIS ADR-035's R5 table (adrs/035-updates, revision 47945): each code the
 * orchestrator answers a refusal with, its HTTP status, and whether it is a
 * caller-facing refusal or an internal failure. The rows are the Update of
 * 2026-10-04 (R5), the Update of 2026-10-05 for the SEAL gateway's refusals
 * (CREDENTIAL_BINDING_REQUIRED to CREDENTIAL_CHANNEL_NOT_CONFIDENTIAL), that
 * day's A3 (CONTEXT_NOT_ALLOWED, the attest route's refusal) and the Update
 * of 2026-10-08 U1 (UPSTREAM_UNAVAILABLE answered 503, not 502), and Zaru
 * ADR-0070 D1 (d)'s TOOL_NOT_IN_PROFILE (a tool the chosen profile does not
 * admit, answered 403 `policy_violation`; ADR-035's Update for it is owed
 * with that record's orchestrator arc). A code is
 * relayed only at its own status (`aegis-orchestrator` 9907ce69,
 * `orchestrator/core/src/domain/seal_session.rs` 286-462). Exported so that
 * test/invoke-refusal-r5-table.test.ts pins it against the record row by row.
 */
export const R5_ROWS: Readonly<
  Record<string, { status: number; internal: boolean }>
> = {
  MALFORMED_ENVELOPE: { status: 400, internal: false },
  SIGNATURE_INVALID: { status: 401, internal: false },
  ENVELOPE_REPLAYED: { status: 401, internal: false },
  SESSION_INACTIVE: { status: 401, internal: false },
  SESSION_EXPIRED: { status: 401, internal: false },
  OPERATOR_ESCALATION_EXPIRED: { status: 401, internal: false },
  TOOL_NOT_ALLOWED: { status: 403, internal: false },
  TOOL_DENIED: { status: 403, internal: false },
  PATH_NOT_ALLOWED: { status: 403, internal: false },
  PATH_TRAVERSAL: { status: 403, internal: false },
  DOMAIN_NOT_ALLOWED: { status: 403, internal: false },
  COMMAND_NOT_ALLOWED: { status: 403, internal: false },
  SUBCOMMAND_NOT_ALLOWED: { status: 403, internal: false },
  POLICY_ARGUMENT_REQUIRED: { status: 403, internal: false },
  LIMIT_EXCEEDED: { status: 403, internal: false },
  RATE_LIMIT_EXCEEDED: { status: 429, internal: false },
  JUDGE_REJECTED: { status: 403, internal: false },
  TENANT_MISMATCH: { status: 403, internal: false },
  INVALID_ARGUMENTS: { status: 422, internal: false },
  QUOTA_EXCEEDED: { status: 422, internal: false },
  NOT_FOUND: { status: 404, internal: false },
  CONFLICT: { status: 409, internal: false },
  NOT_IMPLEMENTED: { status: 501, internal: false },
  EDGE_UNAVAILABLE: { status: 503, internal: false },
  INTERNAL_ERROR: { status: 500, internal: true },
  UPSTREAM_UNAVAILABLE: { status: 503, internal: true },
  SERVICE_UNAVAILABLE: { status: 503, internal: true },
  CREDENTIAL_BINDING_REQUIRED: { status: 403, internal: false },
  CREDENTIAL_REJECTED: { status: 403, internal: false },
  REMOTE_TOOL_ERROR: { status: 422, internal: false },
  CREDENTIAL_CHANNEL_NOT_CONFIDENTIAL: { status: 503, internal: true },
  CONTEXT_NOT_ALLOWED: { status: 403, internal: false },
  TOOL_NOT_IN_PROFILE: { status: 403, internal: false },
};

/**
 * What a refusal for a missing connection or profile needs (Zaru ADR-0070
 * D1): the family that is missing and the Zaru Web page that resolves it.
 */
export interface ConnectionNeeds {
  family: string;
  page: string;
}

/** A connection family: `mailbox`, `calendar`, `github`, `nuclear-notes`, `carbon-forge`, or a server's own name. */
export const CONNECTION_FAMILY = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const PROFILE_PAGE =
  /^\/vault\/profiles(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i;

/**
 * `needs` in D1's shape, or undefined. D1's shape is an object of exactly
 * `family` and `page`: a connection family with the page `/vault/connections`
 * (D1 (c): that page lists every way to connect), or the family `profile`
 * with `/vault/profiles` or `/vault/profiles/<profile id>`. Anything else is
 * dropped (D5), so a client never renders a link this server did not check.
 */
export function connectionNeedsOf(value: unknown): ConnectionNeeds | undefined {
  if (!isPlainObject(value)) return undefined;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "family" || keys[1] !== "page") return undefined;
  const { family, page } = value;
  if (typeof family !== "string" || typeof page !== "string") return undefined;
  if (!CONNECTION_FAMILY.test(family)) return undefined;
  const fits =
    family === "profile" ? PROFILE_PAGE.test(page) : page === "/vault/connections";
  return fits ? { family, page } : undefined;
}

/**
 * The fixed sentence of each internal class (R4, R5), the server's own copy:
 * an internal failure is told by this sentence, never by the body's message.
 */
const INTERNAL_SENTENCES: Readonly<Record<string, string>> = {
  INTERNAL_ERROR:
    "The request could not be completed because of an internal error.",
  UPSTREAM_UNAVAILABLE:
    "A service this tool depends on did not answer. Try again in a moment.",
  SERVICE_UNAVAILABLE: "This tool is not available right now.",
};

/**
 * What the caller is told of a 401 that survived the one re-attest and
 * retry: the orchestrator's sentence ("Attest again ...") is addressed to
 * this server, not to the person, so it goes only to the log.
 */
export const SESSION_NOT_RENEWED_MESSAGE =
  "The session with AEGIS could not be renewed. Try the call again.";

/** The code of an answer the relay does not trust. */
export const INVOKE_FAILED_CODE = "invoke_failed";

const REQUEST_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the caller is told of one orchestrator failure, and how it is logged. */
export interface RelayedFailure {
  /**
   * `refused`: a caller-facing row, relayed. `internal`: an internal row,
   * told by its fixed sentence. `session`: a 401 row after the re-attest.
   * `generic`: anything the relay does not trust.
   */
  kind: "refused" | "internal" | "session" | "generic";
  /** The body's `status` was `policy_violation`. */
  policy: boolean;
  code: string;
  message: string;
  requestId?: string;
  retryAfterSeconds?: number;
  /** A refused row's `error.needs`, kept only in D1's shape (Zaru ADR-0070 D5). */
  needs?: ConnectionNeeds;
  /** The body's own `error.code` and `error.message`, for the log only. */
  upstreamCode?: string;
  upstreamMessage?: string;
}

/**
 * The relay rule (AEGIS ADR-035 R1 to R5). An answer is trusted only when
 * its body has ADR-035's shape (`protocol` "seal/v1", a UUID `request_id`,
 * `status` "policy_violation" or "error", an `error` object with string
 * `code` and `message`) and its (code, HTTP status) is a row of R5. Then a
 * caller-facing row relays `error.code` and `error.message`; an internal row
 * relays the code with the server's own sentence; a 401 row (one that
 * survived the re-attest) is told SESSION_NOT_RENEWED_MESSAGE. Anything else
 * is `invoke_failed` with the route's generic words and the status, and the
 * body's `request_id` only when it is a UUID. A trusted 429's or 503's
 * `Retry-After`, when a whole number of seconds, is `retryAfterSeconds`
 * (ADR-035 U1: an upstream failure is answered 503 with `Retry-After: 5`).
 */
export function relayFailure(
  route: AegisRoute,
  httpStatus: number,
  body: unknown,
  retryAfter: string | null = null,
): RelayedFailure {
  const record = isPlainObject(body) ? body : null;
  const requestId =
    record &&
    typeof record.request_id === "string" &&
    REQUEST_ID_PATTERN.test(record.request_id)
      ? record.request_id
      : undefined;
  const error = record && isPlainObject(record.error) ? record.error : null;
  const shaped =
    record !== null &&
    record.protocol === "seal/v1" &&
    requestId !== undefined &&
    (record.status === "policy_violation" || record.status === "error") &&
    error !== null &&
    typeof error.code === "string" &&
    typeof error.message === "string";
  const code = shaped ? (error!.code as string) : undefined;
  const row = code !== undefined ? R5_ROWS[code] : undefined;
  const upstream = shaped
    ? {
        upstreamCode: error!.code as string,
        upstreamMessage: error!.message as string,
      }
    : {};
  if (!row || row.status !== httpStatus || code === undefined) {
    return {
      kind: "generic",
      policy: false,
      code: INVOKE_FAILED_CODE,
      message: `${GENERIC_FAILURE[route]}: ${httpStatus}`,
      ...(requestId ? { requestId } : {}),
      ...upstream,
    };
  }
  const retryAfterSeconds =
    (httpStatus === 429 || httpStatus === 503) &&
    retryAfter !== null &&
    /^\d+$/.test(retryAfter.trim())
      ? Number(retryAfter.trim())
      : undefined;
  const retry = retryAfterSeconds !== undefined ? { retryAfterSeconds } : {};
  if (row.internal) {
    // An internal failure is told by its class's fixed sentence (R4). A code
    // that is itself a class (INTERNAL_ERROR, UPSTREAM_UNAVAILABLE,
    // SERVICE_UNAVAILABLE) is told by its own sentence; a code of the
    // SERVICE_UNAVAILABLE family (CREDENTIAL_CHANNEL_NOT_CONFIDENTIAL) is
    // told as SERVICE_UNAVAILABLE is. Since ADR-035 U1, UPSTREAM_UNAVAILABLE
    // and SERVICE_UNAVAILABLE share 503, so the status alone no longer
    // names the class.
    const internalClass =
      code in INTERNAL_SENTENCES
        ? code
        : httpStatus === 500
          ? "INTERNAL_ERROR"
          : "SERVICE_UNAVAILABLE";
    return {
      kind: "internal",
      policy: false,
      code,
      message: INTERNAL_SENTENCES[internalClass]!,
      requestId,
      ...retry,
      ...upstream,
    };
  }
  if (httpStatus === 401) {
    return {
      kind: "session",
      policy: false,
      code,
      message: SESSION_NOT_RENEWED_MESSAGE,
      requestId,
      ...upstream,
    };
  }
  const needs = connectionNeedsOf(error!.needs);
  return {
    kind: "refused",
    policy: record!.status === "policy_violation",
    code,
    message: error!.message as string,
    requestId,
    ...retry,
    ...(needs ? { needs } : {}),
    ...upstream,
  };
}

/**
 * The tool result an MCP client sees for a relayed failure: an ordinary
 * result with `isError` true and one text item,
 * `{"error":{"code","message"[,"needs"]},"request_id"[,"retry_after_seconds"]}`.
 * The error is an object so that a reader taking `error.message` (Zaru Web,
 * `components/chat/tool-failure.ts`) shows the message; `needs`, when the
 * orchestrator gave it in D1's shape, sits beside it for a client to link
 * the page that resolves the refusal (Zaru ADR-0070 D2, D5).
 */
export function failureToolResult(failure: RelayedFailure): {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
} {
  const payload: Record<string, unknown> = {
    error: {
      code: failure.code,
      message: failure.message,
      ...(failure.needs ? { needs: failure.needs } : {}),
    },
  };
  if (failure.requestId) payload.request_id = failure.requestId;
  if (failure.retryAfterSeconds !== undefined) {
    payload.retry_after_seconds = failure.retryAfterSeconds;
  }
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: true,
  };
}

function tryParseJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function normalizeToolCallResult(payload: unknown): unknown {
  if (
    payload &&
    typeof payload === "object" &&
    "result" in (payload as Record<string, unknown>) &&
    "jsonrpc" in (payload as Record<string, unknown>)
  ) {
    return (payload as Record<string, unknown>).result;
  }

  return payload;
}

/** A coded refusal, `{ error, message }`, as the orchestrator answered it. */
export interface OrchestratorRefusal {
  error: string;
  message: string;
  [field: string]: unknown;
}

/**
 * The orchestrator's answer on one of the operator escalation's routes
 * (Zaru ADR-0050 D3, D4): its JSON object on a 2xx, or its refusal. A
 * refusal it sent is carried unchanged (the record's Update U1); an
 * orchestrator that could not be reached, or answered without an object
 * carrying a string `error`, is `orchestrator_unavailable` with the status
 * seen (Update U2).
 */
export type OperatorEscalationAnswer =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; refusal: OrchestratorRefusal };

/** How long one escalation request may take before it is unavailable. */
const OPERATOR_ESCALATION_TIMEOUT_MS = 30_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function orchestratorUnavailable(message: string): OperatorEscalationAnswer {
  return { ok: false, refusal: { error: "orchestrator_unavailable", message } };
}

/**
 * The orchestrator issues execution ids as UUIDs and its execution routes
 * parse the path segment as `Uuid`. An id in any other shape can never
 * name an execution. Refusing it here keeps a caller-supplied string from
 * becoming part of the upstream URL's structure. Express decodes the route
 * param, so a slash, backslash, `?` or `#` in it would otherwise re-route
 * the proxied request.
 */
const EXECUTION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidExecutionIdError extends Error {
  constructor() {
    super("executionId must be a UUID");
    this.name = "InvalidExecutionIdError";
  }
}

/**
 * The header naming the profile on `GET /v1/seal/tools`, beside the
 * credential, so the orchestrator computes a key's set from its profile
 * (Zaru ADR-0071 D3). Built against this name before the orchestrator's half
 * names it.
 */
export const PROFILE_HEADER = "X-Zaru-Profile";

/** Whether `contexts` names at least one binding for some server. */
function bindingChosen(contexts: Record<string, string | string[] | null> | undefined): boolean {
  return (
    contexts !== undefined &&
    Object.values(contexts).some(
      (choice) => typeof choice === "string" || (Array.isArray(choice) && choice.length > 0),
    )
  );
}

/**
 * The profile a request carries (Zaru ADR-0071 D3): the one it names
 * (`x-zaru-contexts`'s `@profile`), else, when it chose no binding, the
 * profile chosen for the presenting key, else none. A profile and bindings
 * are never sent together (AEGIS ADR-140 D10).
 */
export function requestProfile(
  user: Pick<ZaruUser, "keyProfile">,
  choice: { profile?: string; contexts?: Record<string, string | string[] | null> },
): string | undefined {
  if (choice.profile !== undefined) return choice.profile;
  return bindingChosen(choice.contexts) ? undefined : user.keyProfile;
}

/**
 * Zaru ADR-0085 W3, AEGIS ADR-111: the header naming the tenant a call for
 * `user` acts in: the validated active tenant (`x-zaru-active-tenant`, which
 * the auth middleware checked against the JWT's memberships) when it is a
 * team tenant (`t-…`) other than the caller's own; none for the caller's
 * own tenant, which the orchestrator takes from the identity. Without it every call acted in the
 * person's own tenant, so a team workspace's own servers were never listed
 * (Zaru conversations 028bd229, 0811e115, 2026-12-05).
 */
export function activeTenantHeaders(user: {
  tenantId?: string;
  ownTenantId?: string;
}): Record<string, string> {
  // The caller's own tenant is never named: the orchestrator takes it from
  // the identity, and its team switch refuses a tenant that is not a team
  // the caller is a member of (an API key's tenant, a tenant user's own).
  return typeof user.tenantId === "string" &&
    user.tenantId.startsWith("t-") &&
    user.tenantId !== user.ownTenantId
    ? { "X-Tenant-Id": user.tenantId }
    : {};
}

/**
 * The key a SEAL session is cached under: the person, the tenant it acts in,
 * and the credential that attested it (zaru ITEM-1514). The orchestrator
 * bounds a call by the credential behind its session (`attested_by`: an API
 * key's or an MCP connection's profile, Zaru ADR-0071 D1-D3), and one client
 * serves every request of its process or isolate, so a session attested by
 * one credential never answers another credential of the same person. The
 * credential is held only as its SHA-256.
 */
function sessionCacheKey(user: ZaruUser): string {
  return JSON.stringify([
    user.userId,
    user.tenantId ?? "personal",
    createHash("sha256").update(user.token).digest("hex"),
  ]);
}

export class OrchestratorClient {
  private readonly baseUrl: string;
  private readonly toolDiscoveryUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly cacheTtlMs: number;
  private readonly sessionCache = new Map<string, ZaruSealSession>();
  private readonly toolCache = new Map<string, ToolDiscoveryCacheEntry>();
  private readonly waitCeilingSeconds: number | null;

  constructor(options: OrchestratorClientOptions = {}) {
    this.waitCeilingSeconds = options.waitCeilingSeconds ?? null;
    this.baseUrl = normalizeBaseUrl(
      options.baseUrl ??
        process.env.AEGIS_ORCHESTRATOR_URL ??
        "http://localhost:8088",
    );
    this.toolDiscoveryUrl =
      options.toolDiscoveryUrl ??
      process.env.AEGIS_TOOL_DISCOVERY_URL ??
      resolveUrl(this.baseUrl, "/v1/seal/tools");
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.cacheTtlMs =
      options.cacheTtlMs ?? Number(process.env.AEGIS_TOOL_CACHE_TTL_MS ?? 5000);
  }

  /**
   * The presenting person's callable set. `choice.profile` is the profile the
   * request carries (`requestProfile`); with no `choice` it is the key's own,
   * so a caller with no request context still lists under the key's profile.
   */
  async listTools(
    user: ZaruUser,
    choice: { profile?: string } = { profile: user.keyProfile },
  ): Promise<AegisToolDefinition[]> {
    const tools = await this.discoverTools(user, choice.profile);
    const ceiling = this.waitCeilingSeconds;
    if (ceiling === null) return tools;
    return tools.map((tool) =>
      isWaitTool(tool.name) ? describeWaitCeiling(tool, ceiling) : tool,
    );
  }

  private async discoverTools(
    user: ZaruUser,
    profile: string | undefined,
  ): Promise<AegisToolDefinition[]> {
    // The listing is the presenting person's callable set (Zaru ADR-0069 D2):
    // the orchestrator computes it from the credential the server attests
    // with, so the cache is keyed by the person (tenant and user) with the
    // context, never by the context alone, and one person's set is never
    // served to another. A new connection shows within the time to live.
    // The profile is part of the key: a key's set is computed from it (Zaru
    // ADR-0071 D3), so a listing under one profile never answers another.
    const cacheKey = JSON.stringify([
      user.tenantId ?? null,
      user.userId,
      user.securityContext,
      profile ?? null,
    ]);
    const cached = this.toolCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.tools;
    }

    // With the credential, `GET /v1/seal/tools` answers the person's set: the
    // context's tools less every connection family they have not connected,
    // their bound servers' tools included, and under an operator escalation
    // the operator context's tools with their plan set (ADR-0069 D1, D7); a
    // credential it cannot authenticate is answered 401, a context the
    // caller may not attest 403. Without one it answers the context's static
    // set.
    const discoveryResponse = await this.fetchImpl(this.toolDiscoveryUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "X-Zaru-Security-Context": user.securityContext,
        ...(user.token ? { Authorization: `Bearer ${user.token}` } : {}),
        ...activeTenantHeaders(user),
        ...(profile !== undefined ? { [PROFILE_HEADER]: profile } : {}),
      },
    });

    if (discoveryResponse.ok) {
      const tools = normalizeToolList(await discoveryResponse.json());
      this.toolCache.set(cacheKey, {
        tools,
        expiresAt: now + this.cacheTtlMs,
      });
      return tools;
    }

    if (discoveryResponse.status !== 404 && discoveryResponse.status !== 405) {
      // The route's body is never passed on as text: it goes through the
      // relay rule, and to the log whole. At aegis-orchestrator 0c60875b
      // the route answers a failure as 500 {"error": <text>}
      // (cli/src/daemon/handlers/seal.rs 703-708), outside ADR-035's shape,
      // so it is told as the generic failure.
      const body = tryParseJson(await discoveryResponse.text());
      const relayed = relayFailure("discovery", discoveryResponse.status, body);
      log("error", "tool.discovery.failed", {
        security_context: user.securityContext,
        upstream_status: discoveryResponse.status,
        upstream_code: relayed.upstreamCode,
        upstream_request_id: relayed.requestId,
        upstream_body: body,
      });
      const told =
        relayed.kind === "generic"
          ? relayed.message
          : `${relayed.code}: ${relayed.message}`;
      throw new Error(
        relayed.requestId ? `${told} (request_id ${relayed.requestId})` : told,
      );
    }

    const result = await this.invokeJsonRpc(user, {
      jsonrpc: "2.0",
      id: "tools-list",
      method: "tools/list",
      params: {},
    });

    const tools = normalizeToolList(result);
    this.toolCache.set(cacheKey, {
      tools,
      expiresAt: now + this.cacheTtlMs,
    });
    return tools;
  }

  async streamExecution(
    user: ZaruUser,
    executionId: string,
  ): Promise<globalThis.Response> {
    if (!EXECUTION_ID_PATTERN.test(executionId)) {
      throw new InvalidExecutionIdError();
    }
    const url = resolveUrl(
      this.baseUrl,
      `/v1/executions/${encodeURIComponent(executionId)}/events`,
    );

    return this.fetchImpl(url, {
      method: "GET",
      headers: {
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        Authorization: `Bearer ${user.token}`,
        ...activeTenantHeaders(user),
      },
    });
  }

  /**
   * Redeem an operator escalation code for the key the caller presents:
   * `POST /v1/operator-escalations` with `{ code }` and the caller's own
   * token as Bearer (Zaru ADR-0050 D3; AEGIS ADR-129 D14). Never through
   * SEAL: the escalation is held by the key, not by a session.
   */
  redeemOperatorEscalation(
    user: ZaruUser,
    code: string,
  ): Promise<OperatorEscalationAnswer> {
    return this.operatorEscalationRequest(
      user,
      "POST",
      "/v1/operator-escalations",
      { code },
    );
  }

  /**
   * End the escalation the caller's key holds:
   * `DELETE /v1/operator-escalations/current` with the caller's own token
   * (Zaru ADR-0050 D4; AEGIS ADR-129 Update U5).
   */
  releaseOperatorEscalation(user: ZaruUser): Promise<OperatorEscalationAnswer> {
    return this.operatorEscalationRequest(
      user,
      "DELETE",
      "/v1/operator-escalations/current",
    );
  }

  private async operatorEscalationRequest(
    user: ZaruUser,
    method: "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<OperatorEscalationAnswer> {
    let response: globalThis.Response;
    let text: string;
    try {
      response = await this.fetchImpl(resolveUrl(this.baseUrl, path), {
        method,
        headers: {
          Accept: "application/json",
          ...(body ? { "Content-Type": "application/json" } : {}),
          Authorization: `Bearer ${user.token}`,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(OPERATOR_ESCALATION_TIMEOUT_MS),
      });
      text = await response.text();
    } catch (error) {
      return orchestratorUnavailable(
        `The orchestrator could not be reached: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const parsed = tryParseJson(text);
    if (response.ok && isPlainObject(parsed)) {
      return { ok: true, body: parsed };
    }
    if (
      !response.ok &&
      isPlainObject(parsed) &&
      typeof parsed.error === "string"
    ) {
      return { ok: false, refusal: parsed as OrchestratorRefusal };
    }
    return orchestratorUnavailable(
      `The orchestrator answered HTTP ${response.status} without an error object.`,
    );
  }

  async invokeTool(
    user: ZaruUser,
    name: string,
    args: Record<string, unknown>,
    id: string | number | null,
    context: {
      requestId?: string;
      /**
       * A conversation's chosen contexts (`x-zaru-contexts`): sent in the
       * signed payload's `params._meta.contexts`, never in the arguments, so
       * the orchestrator calls a chosen context's tool with the chosen
       * binding and the remote server never sees it (AEGIS ADR-132 S7).
       */
      contexts?: Record<string, string | string[] | null>;
      /**
       * The conversation the call was made in (`x-zaru-conversation`): sent
       * unchanged in the signed payload's `params._meta.conversation_id`,
       * never in the arguments, so the orchestrator's approval request names
       * it (AEGIS ADR-126 Update of 2026-10-07 (2), clause 2).
       */
      conversationId?: string;
      /**
       * The conversation's chosen profile (`x-zaru-contexts`'s `@profile`):
       * sent in the signed payload's `params._meta.profile`, never in the
       * arguments and never in `_meta.contexts`, so the orchestrator holds
       * the call to the profile (AEGIS ADR-140 D7, D12).
       */
      profile?: string;
    } = {},
  ): Promise<unknown> {
    const start = process.hrtime.bigint();
    const baseFields: Record<string, unknown> = {
      request_id: context.requestId,
      tool_name: name,
      tenant_id: user.tenantId,
    };
    if (LOG_TOOL_ARGS) {
      // `log()` redacts sensitive fields automatically; this opt-in
      // exists for local debugging only.
      baseFields.args = args;
    }
    logInfo("tool.invoke.start", baseFields);

    const ceiling = this.waitCeilingSeconds;
    const bounded =
      ceiling !== null && isWaitTool(name)
        ? boundWaitArguments(args, ceiling)
        : null;

    // A key's own profile fills `profile` when the request names none and
    // chose no binding (Zaru ADR-0071 D3), on every call whatever path made
    // it; an empty choice is then not sent beside it (AEGIS ADR-140 D10).
    const profile = requestProfile(user, context);
    const contexts = profile !== undefined && context.profile === undefined ? undefined : context.contexts;
    const meta: Record<string, unknown> = {
      ...(contexts ? { contexts } : {}),
      ...(context.conversationId !== undefined
        ? { conversation_id: context.conversationId }
        : {}),
      ...(profile !== undefined ? { profile } : {}),
    };

    try {
      const upstream = await this.invokeJsonRpc(user, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: bounded ? bounded.args : args,
          ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
        },
      });
      const result = bounded
        ? (stillRunningResult(name, upstream, bounded.waitSeconds) ?? upstream)
        : upstream;
      const duration_ms = Number(
        (process.hrtime.bigint() - start) / 1_000_000n,
      );
      logInfo("tool.invoke.end", {
        request_id: context.requestId,
        tool_name: name,
        tenant_id: user.tenantId,
        status: "ok",
        duration_ms,
      });
      return result;
    } catch (error) {
      const duration_ms = Number(
        (process.hrtime.bigint() - start) / 1_000_000n,
      );
      if (error instanceof OrchestratorInvokeError) {
        // The orchestrator answered: the caller gets a tool result by the
        // relay rule, never a JSON-RPC error. A caller-facing refusal is
        // logged at info (ADR-035 R3's level; a 403 or 429 policy refusal as
        // policy_denied), a 401 that survived the re-attest at warn with the
        // orchestrator's own sentence, and an internal or untrusted answer at
        // error with the whole body.
        const relayed = relayFailure(
          error.route,
          error.status,
          error.body,
          error.retryAfter,
        );
        const [level, status] =
          relayed.kind === "refused"
            ? (["info", relayed.policy ? "policy_denied" : "refused"] as const)
            : relayed.kind === "session"
              ? (["warn", "session_not_renewed"] as const)
              : (["error", "upstream_error"] as const);
        log(level, "tool.invoke.end", {
          request_id: context.requestId,
          tool_name: name,
          tenant_id: user.tenantId,
          status,
          duration_ms,
          upstream_route: error.route,
          upstream_status: error.status,
          upstream_code: relayed.upstreamCode,
          upstream_request_id: relayed.requestId,
          upstream_message: relayed.upstreamMessage,
          upstream_body: error.body,
        });
        return failureToolResult(relayed);
      }
      const status =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError")
          ? "timeout"
          : "upstream_error";
      log("error", "tool.invoke.end", {
        request_id: context.requestId,
        tool_name: name,
        tenant_id: user.tenantId,
        status,
        duration_ms,
        error: error instanceof Error ? error : { message: String(error) },
      });
      throw error;
    }
  }

  /**
   * The tools of each remote server the conversation chose a binding for
   * (AEGIS ADR-132 S8): a signed `tools/list` with `params._meta.contexts`
   * to `POST /v1/seal/context-tools`, under the person's SEAL session. The
   * orchestrator lists each chosen server with the chosen binding and
   * filters by the session's context. A conversation on a profile sends
   * `params._meta.profile` alone instead, and the orchestrator lists the
   * profile's bindings, only the tools the profile allows (AEGIS ADR-140
   * D7, D12). A refusal or failure is thrown as `OrchestratorInvokeError`;
   * the caller decides what to list instead. Each chosen own server the
   * orchestrator could not list is answered in `unlisted` with its reason
   * (AEGIS ADR-137 R6, R8).
   */
  async listContextTools(
    user: ZaruUser,
    choice:
      | { contexts: Record<string, string | string[] | null> }
      | { profile: string },
  ): Promise<ContextToolListing> {
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: null,
      method: "tools/list",
      params: {
        _meta:
          "profile" in choice
            ? { profile: choice.profile }
            : { contexts: choice.contexts },
      },
    };
    const post = async (session: ZaruSealSession) =>
      this.fetchImpl(resolveUrl(this.baseUrl, "/v1/seal/context-tools"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.securityToken}`,
        },
        body: JSON.stringify(
          buildSealEnvelope(session.securityToken, payload, session.keyPair.privateKey),
        ),
        signal: AbortSignal.timeout(30_000),
      });
    const cacheKey = sessionCacheKey(user);
    let response = await post(await this.getOrCreateSession(user));
    if (response.status === 401) {
      // As a tool call: only a 401 is a session condition; attest again once.
      this.sessionCache.delete(cacheKey);
      const fresh = await this.createSession(user);
      this.cacheSession(cacheKey, fresh);
      response = await post(fresh);
    }
    if (!response.ok) {
      throw new OrchestratorInvokeError(
        response.status,
        tryParseJson(await response.text()),
        { retryAfter: response.headers.get("retry-after") },
      );
    }
    const answer = await response.json();
    return { tools: normalizeToolList(answer), unlisted: unlistedOf(answer), stale: staleOf(answer) };
  }

  /**
   * The ids of the caller's active own-server bindings of `server` (AEGIS
   * ADR-137 R1, ADR-158): `GET /v1/credentials` with the caller's own token,
   * which answers the bindings the context listing dials (the person's own
   * and the tenant's and teams' bindings they may use), kept when the
   * provider is `server`, the status `active` and `metadata.service_url`
   * set. An own server's tools are never in the person's listing (R8), so
   * this, not the listing, says whether the person has connected it. A
   * refusal or a body of another shape is thrown.
   */
  async listOwnServerBindings(user: ZaruUser, server: string): Promise<string[]> {
    return (await this.activeBindings(user, server))
      .filter((binding) => binding.serviceUrl !== undefined)
      .map((binding) => binding.id);
  }

  /**
   * The ids of the person's active bindings of `server`, whatever kind: a
   * family Zaru names (GitHub, Carbon Forge, a mailbox) is connected exactly
   * when one is held, whether or not its tools could be listed just now.
   */
  async listServerBindings(user: ZaruUser, server: string): Promise<string[]> {
    return (await this.activeBindings(user, server)).map((binding) => binding.id);
  }

  /**
   * The person's active bindings of `server` (`GET /v1/credentials`): in a
   * team tenant, the team's listing and then each of the person's own the
   * team's does not hold, because a personal binding is the caller's own in
   * any tenant (AEGIS ADR-158 R14, Zaru ADR-0085 W5); in the person's own
   * tenant, their listing.
   */
  private async activeBindings(
    user: ZaruUser,
    server: string,
  ): Promise<Array<{ id: string; serviceUrl?: string }>> {
    const team = activeTenantHeaders(user);
    const listings = await Promise.all(
      Object.keys(team).length > 0
        ? [this.bindingsListing(user, server, team), this.bindingsListing(user, server, {})]
        : [this.bindingsListing(user, server, {})],
    );
    const seen = new Set<string>();
    return listings.flat().filter((binding) => {
      if (seen.has(binding.id)) return false;
      seen.add(binding.id);
      return true;
    });
  }

  private async bindingsListing(
    user: ZaruUser,
    server: string,
    tenant: Record<string, string>,
  ): Promise<Array<{ id: string; serviceUrl?: string }>> {
    const response = await this.fetchImpl(resolveUrl(this.baseUrl, "/v1/credentials"), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${user.token}`,
        ...tenant,
      },
      signal: AbortSignal.timeout(PROFILE_READ_TIMEOUT_MS),
    });
    const body = tryParseJson(await response.text());
    const credentials = isPlainObject(body) ? body.credentials : undefined;
    if (!response.ok || !Array.isArray(credentials)) {
      throw new Error(
        `AEGIS credential listing failed${tenant["X-Tenant-Id"] ? ` in ${tenant["X-Tenant-Id"]}` : ""}: ${response.status}`,
      );
    }
    return credentials.flatMap((binding) => {
      if (!isPlainObject(binding)) return [];
      const { id, provider, status, metadata } = binding;
      if (typeof id !== "string" || provider !== server || status !== "active") return [];
      const serviceUrl = isPlainObject(metadata) ? metadata.service_url : undefined;
      return [typeof serviceUrl === "string" && serviceUrl.length > 0 ? { id, serviceUrl } : { id }];
    });
  }


  /**
   * The conversation's chosen profile, read once as the caller: `GET
   * /v1/profiles/{id}` with the caller's own token (AEGIS ADR-140 D3, D12),
   * answered `{"profile": {...}}` to its owner. Its name, default Carbon
   * Forge workspace and instructions are what the model is taught. A refusal
   * (404 for a profile not the caller's, 403 without `profile:read`), a
   * failure or an answer of another shape is null and logged: the model is
   * taught no profile, and the calls still carry it, for the orchestrator to
   * refuse.
   */
  async getProfile(
    user: ZaruUser,
    profileId: string,
  ): Promise<ChosenProfileAnswer | null> {
    let response: globalThis.Response;
    let text: string;
    try {
      response = await this.fetchImpl(
        resolveUrl(this.baseUrl, `/v1/profiles/${encodeURIComponent(profileId)}`),
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${user.token}`,
            ...activeTenantHeaders(user),
          },
          signal: AbortSignal.timeout(PROFILE_READ_TIMEOUT_MS),
        },
      );
      text = await response.text();
    } catch (error) {
      log("warn", "profile.read.failed", {
        profile_id: profileId,
        error: error instanceof Error ? error : { message: String(error) },
      });
      return null;
    }
    const body = tryParseJson(text);
    const profile = isPlainObject(body) ? body.profile : undefined;
    if (!response.ok || !isPlainObject(profile) || typeof profile.name !== "string") {
      log("warn", "profile.read.failed", {
        profile_id: profileId,
        upstream_status: response.status,
        upstream_body: body,
      });
      return null;
    }
    const optional = (value: unknown): string | null =>
      typeof value === "string" && value.length > 0 ? value : null;
    return {
      name: profile.name,
      notes_workspace: optional(profile.notes_workspace),
      instructions: optional(profile.instructions),
    };
  }

  private async invokeJsonRpc(
    user: ZaruUser,
    payload: JsonRpcRequest,
  ): Promise<unknown> {
    const session = await this.getOrCreateSession(user);
    const envelope = buildSealEnvelope(
      session.securityToken,
      payload,
      session.keyPair.privateKey,
    );
    const response = await this.fetchImpl(
      resolveUrl(this.baseUrl, "/v1/seal/invoke"),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.securityToken}`,
        },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(330_000),
      },
    );

    const cacheKey = sessionCacheKey(user);
    if (response.status === 401) {
      this.sessionCache.delete(cacheKey);
      return this.invokeJsonRpcWithFreshSession(user, payload);
    }

    if (!response.ok) {
      const body = tryParseJson(await response.text());
      // Only a 401 is a session condition (AEGIS ADR-035 R5, R8: every
      // session condition is 401). Any other status is a refusal of the call
      // itself, or a failure a new session does not cure: not re-attested.
      throw new OrchestratorInvokeError(response.status, body, {
        retryAfter: response.headers.get("retry-after"),
      });
    }

    return normalizeToolCallResult(await response.json());
  }

  private async invokeJsonRpcWithFreshSession(
    user: ZaruUser,
    payload: JsonRpcRequest,
  ): Promise<unknown> {
    const session = await this.createSession(user);
    this.cacheSession(sessionCacheKey(user), session);
    const envelope = buildSealEnvelope(
      session.securityToken,
      payload,
      session.keyPair.privateKey,
    );
    const response = await this.fetchImpl(
      resolveUrl(this.baseUrl, "/v1/seal/invoke"),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${session.securityToken}`,
        },
        body: JSON.stringify(envelope),
        signal: AbortSignal.timeout(330_000),
      },
    );

    if (!response.ok) {
      const body = await response.text();
      throw new OrchestratorInvokeError(response.status, tryParseJson(body), {
        retryAfter: response.headers.get("retry-after"),
      });
    }

    return normalizeToolCallResult(await response.json());
  }

  private async getOrCreateSession(user: ZaruUser): Promise<ZaruSealSession> {
    const cacheKey = sessionCacheKey(user);
    const existing = this.sessionCache.get(cacheKey);
    if (
      existing &&
      existing.securityContext === user.securityContext &&
      Date.now() < existing.expiresAt
    ) {
      return existing;
    }

    const session = await this.createSession(user);
    this.cacheSession(cacheKey, session);
    return session;
  }

  /**
   * Store a session, dropping every expired one: the cache is keyed by the
   * credential, so a refreshed JWT leaves its predecessor's entry behind and
   * nothing else would ever remove it.
   */
  private cacheSession(cacheKey: string, session: ZaruSealSession): void {
    const now = Date.now();
    for (const [key, cached] of this.sessionCache) {
      if (cached.expiresAt <= now) this.sessionCache.delete(key);
    }
    this.sessionCache.set(cacheKey, session);
  }

  private async createSession(user: ZaruUser): Promise<ZaruSealSession> {
    if (!user.token) {
      // Hard requirement: /v1/seal/attest now authenticates the caller via
      // the orchestrator's JWT/API-key middleware and derives the SEAL
      // session tenant from the resolved UserIdentity (ADR-097). Without a
      // forwarded Bearer token the orchestrator cannot identify the user
      // and would fall back to a global tenant — which is the cross-tenant
      // leak this change closes. Refuse to attest rather than leak.
      throw new Error(
        "zaru-mcp-server: cannot attest SEAL session without user Bearer token",
      );
    }
    const sessionId = createSessionId();
    const keyPair = createSessionKeyPair();
    const response = await this.fetchImpl(
      resolveUrl(this.baseUrl, "/v1/seal/attest"),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Forward the consumer user's own Bearer token (Keycloak JWT or
          // aegis_* API key) so the orchestrator's auth middleware can
          // resolve the authenticated UserIdentity and derive the canonical
          // tenant from its claims rather than defaulting to a global
          // singleton.
          Authorization: `Bearer ${user.token}`,
          // The session acts in the active team tenant: the orchestrator's
          // attest switches to it (`attest_team_tenant`, membership checked)
          // and lists and invokes in it.
          ...activeTenantHeaders(user),
        },
        body: JSON.stringify({
          workload_id: `zaru:${user.userId}:${sessionId}`,
          security_context: user.securityContext,
          ...(user.isOperator
            ? { aegis_role: user.tier }
            : { zaru_tier: user.tier }),
          // tenant_id is intentionally omitted: the orchestrator derives
          // the canonical tenant from the authenticated identity now. A
          // body-supplied tenant_id is tolerated-but-ignored by the
          // orchestrator for non-delegating callers (so deploy ordering of
          // the two repos does not matter).
          // No container_id: the server is not a container on the
          // orchestrator's runtime (it runs as a Cloudflare Worker, Zaru
          // ADR-0045), and a container_id makes the orchestrator inspect that
          // name and refuse. The caller's Bearer is the identity;
          // workload_id carries the audit correlation.
          public_key: keyPair.publicKeyRaw.toString("base64"),
        }),
      },
    );

    if (!response.ok) {
      // Never the route's text: `invokeTool` tells the caller by the relay
      // rule and logs the body. At aegis-orchestrator 0c60875b the route
      // answers {"error": <text>} (cli/src/daemon/handlers/seal.rs 490-497,
      // 552-560), outside ADR-035's shape, and that text can carry a
      // repository's error, so it is told as the generic failure.
      throw new OrchestratorInvokeError(
        response.status,
        tryParseJson(await response.text()),
        { route: "attest" },
      );
    }

    const body = (await response.json()) as AttestationResponse;
    if (!body.security_token) {
      throw new Error("Attestation response did not include security_token");
    }

    const expiresAt = body.expires_at
      ? new Date(body.expires_at).getTime()
      : Date.now() + 50 * 60 * 1000;

    return {
      sessionId,
      securityToken: body.security_token,
      securityContext: user.securityContext,
      keyPair,
      expiresAt,
    };
  }
}
