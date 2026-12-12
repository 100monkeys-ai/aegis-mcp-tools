import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { createPrivateKey, sign } from "crypto";
import { buildCanonicalMessage, canonicalize } from "../src/mcp/seal.js";

// seal-protocol test-vectors/canonical-json.json: the vectors every SEAL
// implementation is tested against (SEAL v1 RFC section 7.3).
const vectors = JSON.parse(
  readFileSync(new URL("./fixtures/seal-canonical-json.json", import.meta.url), "utf8"),
);

test("every shared vector is serialized as JCS (RFC 8785)", () => {
  for (const v of vectors.canonicalize) {
    assert.equal(canonicalize(JSON.parse(v.input)), v.expected, v.name);
  }
});

test("each shared envelope's canonical message and signature are the vector's", () => {
  const seed = Buffer.from(vectors.envelopes.private_key_seed_hex, "hex");
  const key = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  for (const c of vectors.envelopes.cases) {
    const message = buildCanonicalMessage(c.security_token, JSON.parse(c.payload), c.timestamp);
    assert.equal(message.toString("utf-8"), c.canonical, c.name);
    assert.equal(sign(null, message, key).toString("base64"), c.signature, c.name);
  }
});

test("a payload outside I-JSON is refused before it is signed", () => {
  for (const r of vectors.refuse_at_signing_and_verification) {
    assert.throws(
      () => buildCanonicalMessage("t", JSON.parse(r.payload), "2026-12-12T12:00:00Z"),
      /I-JSON/,
      r.name,
    );
  }
});
