import test from "node:test";
import assert from "node:assert/strict";

import { logError, redact } from "../src/logging.js";

// zaru ITEM-1533: the logger's redaction knew a short list of exact field
// names and a whole-string JWT. Common credential names, camelCase and
// header spellings, AEGIS API keys and Bearer values inside a string passed
// through, and an upstream body is logged whole (Zaru ADR-0050 E5, E6), so a
// credential in it reached the log.

const AEGIS_KEY = "aegis_Q7vX2mK9pL4rT8wZ1nB6cD3fG5hJ0sYa";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signaturepartXYZ_-abc";
const OPAQUE = "s3cr3t-0paque-value-91f2";

function captureStdout(fn: () => void): Array<Record<string, unknown>> {
  const original = process.stdout.write.bind(process.stdout);
  const chunks: string[] = [];
  (process.stdout.write as unknown) = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = original;
  }
  return chunks
    .join("")
    .split("\n")
    .filter((s) => s.length > 0)
    .map((s) => JSON.parse(s) as Record<string, unknown>);
}

const NAMES = [
  "api_key",
  "apiKey",
  "x-api-key",
  "access_token",
  "accessToken",
  "refresh_token",
  "id_token",
  "security_token",
  "session_token",
  "client_secret",
  "clientSecret",
  "private_key",
  "proxy-authorization",
];

test("redact() scrubs each common credential field name, top-level, nested and in arrays", () => {
  for (const name of NAMES) {
    const out = redact({
      [name]: OPAQUE,
      nested: { [name]: OPAQUE, list: [{ [name]: OPAQUE }] },
    }) as Record<string, unknown>;
    const nested = out.nested as Record<string, unknown>;
    const item = (nested.list as Array<Record<string, unknown>>)[0]!;
    assert.equal(out[name], "<redacted>", name);
    assert.equal(nested[name], "<redacted>", `nested ${name}`);
    assert.equal(item[name], "<redacted>", `array ${name}`);
  }
});

test("redact() scrubs an AEGIS key, a Bearer value and a JWT by shape, alone and inside a string", () => {
  const out = redact({
    note: AEGIS_KEY,
    message: `key ${AEGIS_KEY} was refused`,
    header: `Authorization: Bearer ${OPAQUE}`,
    detail: { text: `token ${JWT} expired`, list: [`Bearer ${JWT}`] },
  }) as Record<string, unknown>;
  const text = JSON.stringify(out);
  assert.doesNotMatch(text, /aegis_Q7vX2mK9/);
  assert.doesNotMatch(text, /s3cr3t-0paque/);
  assert.doesNotMatch(text, /eyJhbGciOiJIUzI1NiJ9/);
  assert.equal(out.note, "<redacted>");
  assert.equal(out.message, "key <redacted> was refused");
  assert.equal(out.header, "Authorization: Bearer <redacted>");
});

test("redact() keeps what is not a credential", () => {
  const input = {
    tool_name: "aegis.task.list",
    field: "aegis_role",
    database: "aegis_harness_executions_0b6c",
    sentence: "The bearer of this message is welcome.",
    token_count: 12,
  };
  assert.deepEqual(redact(input), input);
});

test("log(): an upstream body is logged with every credential in it redacted", () => {
  const records = captureStdout(() => {
    logError("tool.invoke.end", {
      upstream_status: 500,
      upstream_body: {
        error: `attest refused for ${AEGIS_KEY}`,
        access_token: OPAQUE,
        echo: { headers: { "x-api-key": OPAQUE, authorization: `Bearer ${OPAQUE}` } },
      },
    });
  });
  assert.equal(records.length, 1);
  const line = JSON.stringify(records[0]);
  assert.doesNotMatch(line, /aegis_Q7vX2mK9/);
  assert.doesNotMatch(line, /s3cr3t-0paque/);
  const body = records[0]!.upstream_body as Record<string, unknown>;
  assert.equal(body.error, "attest refused for <redacted>");
  assert.equal(body.access_token, "<redacted>");
});
