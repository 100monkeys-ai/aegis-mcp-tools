// zaru ITEM-1848: Zaru Web's own text never reaches the MCP caller. A memory
// or chat call that fails is told a fixed sentence; its detail goes only to
// the log, as the conversation tools already do (Zaru ADR-0050 E1).
import test from "node:test";
import assert from "node:assert/strict";

import { ZaruClient, type ZaruMemoryRecord } from "../src/clients/zaru-client.js";
import {
  handleZaruChat,
  handleZaruMemoryGet,
  handleZaruMemorySet,
} from "../src/mcp/streamable-http.js";
import type { ZaruUser } from "../src/middleware/auth.js";

const USER: ZaruUser = {
  userId: "user-1",
  tier: "pro",
  securityContext: "zaru-pro",
  token: "aegis_key_abc",
  isOperator: false,
};

const DETAIL = "<html>TypeError at /srv/zaru-client/app/routes/api/zaru-memory.ts:41</html>";
const quiet = { warn: () => {}, error: () => {} };

function answering(response: () => Response): ZaruClient {
  return new ZaruClient({ baseUrl: "https://zaru.example/", fetchImpl: async () => response() });
}

test("zaru.memory.get and zaru.memory.set answer a fixed sentence, none of Zaru Web's text", async () => {
  const failing = { getMemory: async (): Promise<ZaruMemoryRecord> => { throw new Error(DETAIL); } };
  const got = await handleZaruMemoryGet(failing, USER, quiet);
  assert.equal(got.isError, true);
  assert.doesNotMatch(got.content[0]!.text, /srv\/zaru-client|TypeError/);
  assert.equal(JSON.parse(got.content[0]!.text).error, "zaru.memory.get failed");

  const failingSet = { setMemory: async (): Promise<ZaruMemoryRecord> => { throw new Error(DETAIL); } };
  const set = await handleZaruMemorySet(failingSet, USER, { content: "x", version: 1 }, quiet);
  assert.equal(set.isError, true);
  assert.doesNotMatch(set.content[0]!.text, /srv\/zaru-client|TypeError/);
  assert.equal(JSON.parse(set.content[0]!.text).error, "zaru.memory.set failed");
});

test("ZaruClient's memory errors name the status, not Zaru Web's body", async () => {
  const client = answering(() => new Response(DETAIL, { status: 500 }));
  await assert.rejects(client.getMemory(USER), (err: Error) => {
    assert.match(err.message, /getMemory failed: 500/);
    assert.doesNotMatch(err.message, /srv\/zaru-client/);
    return true;
  });
  await assert.rejects(client.setMemory(USER, "x", 1), (err: Error) => {
    assert.match(err.message, /setMemory failed: 500/);
    assert.doesNotMatch(err.message, /srv\/zaru-client/);
    return true;
  });
});

test("zaru.chat: an uncoded refusal and an unreachable Zaru Web carry none of Zaru Web's text", async () => {
  const refused = await answering(() => new Response(DETAIL, { status: 502 })).chat(USER, { message: "hi" });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.refusal.error, "turn_failed");
  assert.doesNotMatch(!refused.ok ? refused.refusal.message : "", /srv\/zaru-client|<html>/);

  const unreachable = {
    chat: async () => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:3000 /srv/zaru-client");
    },
  };
  const result = await handleZaruChat(unreachable, USER, { message: "hi" }, false);
  assert.equal(result.isError, true);
  const refusal = JSON.parse(result.content[0]!.text);
  assert.equal(refusal.error, "turn_failed");
  assert.doesNotMatch(refusal.message, /ECONNREFUSED|10\.0\.0\.5|srv/);
});
