/// <reference types="node" />
// Dependency-free structured JSON logger for the zaru-mcp-server.
//
// Writes one JSON object per line to stdout via `process.stdout.write` —
// promtail scrapes container stdout into Loki. Uses `process.stdout.write`
// rather than `console.log` to bypass Node's potential reordering and
// buffering quirks under load (console.log goes through util.formatWithOptions
// and may interleave with stderr in pipelines). One newline-terminated JSON
// document per call gives Loki/JSON parsers a clean record boundary.

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function resolveThreshold(): number {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  if (raw in LEVEL_RANK) return LEVEL_RANK[raw as LogLevel];
  return LEVEL_RANK.info;
}

// Resolved on every call so tests can mutate `process.env.LOG_LEVEL`
// at runtime; cost is negligible (one map lookup per log call).

// A field is a credential's by its name, read case-insensitively with
// camelCase and `-` spelled as `_` (`apiKey`, `x-api-key` and `api_key` are
// one name). zaru ITEM-1533.
const SENSITIVE_KEY_PATTERN =
  /^(authorization|proxy_authorization|cookie|set_cookie|x_tenant_id|bearer|secret|token|password|passwd|webhook_secret|signed_envelope|api_key|apikey|x_api_key|access_token|refresh_token|id_token|security_token|session_token|client_secret|private_key)$/i;

function sensitiveKey(key: string): boolean {
  const spelled = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/-/g, "_");
  return SENSITIVE_KEY_PATTERN.test(spelled);
}

const REDACTED = "<redacted>";

// A credential is also known by its shape wherever it stands in a string,
// whatever field holds it: an upstream body is logged whole (Zaru ADR-0050
// E5, E6), so a key or token it echoes is scrubbed here. A Bearer value keeps
// its scheme word; a JWT and an AEGIS API key (`aegis_` and an alphanumeric
// suffix, aegis-orchestrator `cli/src/daemon/handlers/api_keys.rs`) become
// the marker.
const BEARER_VALUE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g;
const JWT_SHAPE = /\b(eyJ[A-Za-z0-9_-]+\.){2}[A-Za-z0-9_-]+/g;
const AEGIS_KEY_SHAPE = /\baegis_[A-Za-z0-9]{20,}\b/g;

function redactString(value: string): string {
  return value
    .replace(BEARER_VALUE, `Bearer ${REDACTED}`)
    .replace(JWT_SHAPE, REDACTED)
    .replace(AEGIS_KEY_SHAPE, REDACTED);
}

/**
 * Recursively scrub values that look like credentials. Returns a new
 * structure — the input is never mutated. Applied automatically inside
 * `log()` so callers cannot accidentally leak.
 */
export function redact(
  value: unknown,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value == null) return value;
  if (typeof value === "string") {
    return redactString(value);
  }
  if (typeof value !== "object") return value;
  if (seen.has(value as object)) return "<cycle>";
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((v) => redact(v, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (sensitiveKey(k)) {
      out[k] = REDACTED;
    } else {
      out[k] = redact(v, seen);
    }
  }
  return out;
}

function serializeError(err: Error): Record<string, unknown> {
  const stack = typeof err.stack === "string" ? err.stack.split("\n") : [];
  // Drop the "<Name>: <message>" header line if present, keep the last 5 frames.
  const frames =
    stack.length > 0 && stack[0].startsWith(err.name) ? stack.slice(1) : stack;
  return {
    message: err.message,
    name: err.name,
    stack_tail: frames.slice(-5).map((s) => s.trim()),
  };
}

function preprocess(value: unknown, seen: WeakSet<object>): unknown {
  if (value instanceof Error) return serializeError(value);
  if (value == null) return value;
  if (typeof value !== "object") return value;
  if (seen.has(value as object)) return "<cycle>";
  seen.add(value as object);
  if (Array.isArray(value)) return value.map((v) => preprocess(v, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = preprocess(v, seen);
  }
  return out;
}

export function log(
  level: LogLevel,
  event: string,
  fields: Record<string, unknown> = {},
): void {
  if (LEVEL_RANK[level] < resolveThreshold()) return;

  const processed = preprocess(fields, new WeakSet()) as Record<
    string,
    unknown
  >;
  const redacted = redact(processed) as Record<string, unknown>;

  const record = {
    ts: new Date().toISOString(),
    level,
    event,
    ...redacted,
  };

  let line: string;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      event: "log.serialize_failed",
      original_event: event,
    });
  }
  process.stdout.write(line + "\n");
}

export const logDebug = (event: string, fields?: Record<string, unknown>) =>
  log("debug", event, fields);
export const logInfo = (event: string, fields?: Record<string, unknown>) =>
  log("info", event, fields);
export const logWarn = (event: string, fields?: Record<string, unknown>) =>
  log("warn", event, fields);
export const logError = (event: string, fields?: Record<string, unknown>) =>
  log("error", event, fields);
