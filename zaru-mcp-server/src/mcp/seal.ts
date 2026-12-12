import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "crypto";
import type { JsonRpcRequest, SealEnvelope } from "./types.js";

export interface SessionKeyPair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicKeyRaw: Buffer;
}

export interface ZaruSealSession {
  sessionId: string;
  securityToken: string;
  securityContext: string;
  keyPair: SessionKeyPair;
  expiresAt: number;
}

/** The largest magnitude an I-JSON number may have (RFC 7493 section 2.2). */
const IJSON_LIMIT = Number.MAX_SAFE_INTEGER;

/**
 * Refuses a payload outside I-JSON (RFC 7493): a number that is not finite or
 * whose magnitude exceeds 2^53 - 1 is never signed (SEAL v1 RFC section 7.3).
 */
export function assertIJson(value: unknown, path = "payload"): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > IJSON_LIMIT) {
      throw new Error(
        `${path} is outside I-JSON: ${value} is not a finite number within +/-(2^53-1)`,
      );
    }
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => assertIJson(item, `${path}[${i}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertIJson(v, `${path}.${k}`);
  }
}

/**
 * The JSON Canonicalization Scheme (RFC 8785) serialization of a value: names
 * sorted by UTF-16 code units at every level, ECMAScript number and string
 * serialization, no whitespace. The string is built here, never through a new
 * object, which would list integer-like names first in numeric order. A member
 * whose value is undefined is left out, as JSON.stringify leaves it out.
 */
export function canonicalize(value: unknown): string {
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error(`JCS cannot serialize the number ${value}`);
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const members = Object.keys(record)
    .sort()
    .filter((k) => record[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalize(record[k])}`);
  return `{${members.join(",")}}`;
}

export function createSessionKeyPair(): SessionKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as JsonWebKey;

  if (!jwk.x) {
    throw new Error("Unable to export Ed25519 public key for SEAL attestation");
  }

  return {
    privateKey,
    publicKey,
    publicKeyRaw: Buffer.from(jwk.x, "base64url"),
  };
}

export function createSessionId(): string {
  return randomUUID();
}

export function buildCanonicalMessage(
  securityToken: string,
  payload: JsonRpcRequest,
  timestampIso: string,
): Buffer {
  const timestampUnix = Math.floor(new Date(timestampIso).getTime() / 1000);
  if (!Number.isFinite(timestampUnix)) {
    throw new Error(`Invalid SEAL timestamp: ${timestampIso}`);
  }

  assertIJson(payload);
  return Buffer.from(
    canonicalize({
      payload,
      security_token: securityToken,
      timestamp: timestampUnix,
    }),
    "utf-8",
  );
}

export function buildSealEnvelope(
  securityToken: string,
  payload: JsonRpcRequest,
  privateKey: SessionKeyPair["privateKey"],
  timestampIso = new Date().toISOString(),
): SealEnvelope {
  const message = buildCanonicalMessage(securityToken, payload, timestampIso);
  const signature = sign(null, message, privateKey).toString("base64");

  return {
    protocol: "seal/v1",
    security_token: securityToken,
    signature,
    payload,
    timestamp: timestampIso,
  };
}
