// `zaru.connection.needed` for a family Zaru names (GitHub, Carbon Forge, a
// mailbox, a calendar) whose tools are missing from the person's listing
// while the person holds a binding of it, arc `tools-vanish-until-reselect`
// (Zaru conversation 1083b539, 2026-12-01 00:01:15Z):
//
// The orchestrator could not read the person's GitHub credential (its
// OpenBao token had expired), so GitHub's tools were in neither the person's
// listing nor the turn's. Reading the person's listing alone, the answer was
// "GitHub is not connected to Zaru. Connect it on the Connections page" to a
// person who had connected GitHub and chosen it, and the companion sent them
// to connect it again. A family is not connected only when the person holds
// no active binding of it (`GET /v1/credentials`); when it is held and
// chosen and its tools are missing, the context listing says why
// (`unlisted`, AEGIS ADR-137 R6, R8), and the answer is "connected and
// chosen, but its tools could not be listed just now: <why>".
//
// The orchestrator is a stub: the test never reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  OrchestratorClient,
  OrchestratorInvokeError,
  type UnlistedContext,
} from "../src/mcp/orchestrator-client.js";
import { createMcpServerForUser, type McpRequestContext } from "../src/mcp/streamable-http.js";
import type { ZaruUser } from "../src/middleware/auth.js";

const BINDING_ID = "c005bdfa-5a1e-4c55-9d1f-2f0e8b7a6c41";
const PROFILE_ID = "5f0c2d1e-8a3b-4c7d-9e6f-0a1b2c3d4e5f";
const UNREADABLE =
  "Your 'github' credential could not be read just now, so its tools could not be listed. Ask again in a moment.";
const CONNECTIONS = { family: "github", page: "/vault/connections" };

type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };
const tool = (name: string): Tool => ({ name, description: name, inputSchema: { type: "object", properties: {} } });

interface Stub {
  /** The person's own listing, GitHub's tools missing from it. */
  listed: string[];
  /** The person's active bindings of the asked server. */
  bindings: string[];
  /** The context listing's answer, or the error it throws. */
  context?: { tools: string[]; unlisted: UnlistedContext[] } | Error;
  calls: string[];
}

function stubClient(stub: Stub): OrchestratorClient {
  return {
    listTools: async () => {
      stub.calls.push("listTools");
      return stub.listed.map(tool);
    },
    listServerBindings: async (_user: ZaruUser, server: string) => {
      stub.calls.push(`listServerBindings ${server}`);
      return stub.bindings;
    },
    listOwnServerBindings: async () => {
      throw new Error("a family Zaru names is not a person's own server");
    },
    listContextTools: async (_user: ZaruUser, choice: unknown) => {
      stub.calls.push(`listContextTools ${JSON.stringify(choice)}`);
      if (stub.context instanceof Error) throw stub.context;
      const answer = stub.context ?? { tools: [], unlisted: [] };
      return { tools: answer.tools.map(tool), unlisted: answer.unlisted };
    },
    invokeTool: async () => {
      throw new Error("zaru.connection.needed must call nothing but the listings");
    },
  } as unknown as OrchestratorClient;
}

const USER: ZaruUser = {
  userId: "user-1",
  tier: "pro",
  securityContext: "zaru-pro",
  token: "a.b.c",
  isOperator: false,
  tenantId: "tenant-1",
};

async function needed(stub: Stub, context: McpRequestContext): Promise<Record<string, unknown>> {
  const server = createMcpServerForUser(USER, new Set(), "connection-needed-built-in", stubClient(stub), context);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "connection-needed-built-in", version: "0" });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({
      name: "zaru.connection.needed",
      arguments: { family: "github" },
    })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
    assert.notEqual(result.isError, true, result.content[0]?.text);
    return JSON.parse(result.content[0]!.text);
  } finally {
    await client.close();
    await server.close();
  }
}

const CHOSEN_TURN: McpRequestContext = { zaruTurn: true, contexts: { github: BINDING_ID } };

test("GitHub held and chosen, its credential unreadable: connected and chosen, and why its tools are missing", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: {
      tools: [],
      unlisted: [{ server: "github", binding_id: BINDING_ID, code: "UPSTREAM_UNAVAILABLE", message: UNREADABLE }],
    },
    calls: [],
  };
  const answer = await needed(stub, CHOSEN_TURN);
  assert.deepEqual(answer, {
    needs: null,
    sentence: `Your GitHub is connected and chosen for this conversation, but its tools could not be listed just now: ${UNREADABLE}`,
  });
  assert.deepEqual(stub.calls, [
    "listTools",
    "listServerBindings github",
    `listContextTools {"contexts":{"github":"${BINDING_ID}"}}`,
  ]);
});

test("GitHub held and chosen, the whole context listing refused: connected and chosen, with the relayed reason", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: new OrchestratorInvokeError(503, { error: { code: "UPSTREAM_UNAVAILABLE", message: UNREADABLE } }),
    calls: [],
  };
  const answer = await needed(stub, CHOSEN_TURN);
  assert.equal(answer.needs, null);
  assert.match(
    String(answer.sentence),
    /^Your GitHub is connected and chosen for this conversation, but its tools could not be listed just now: /,
  );
});

test("GitHub held and chosen on a profile whose listing could not list it: connected and chosen, and why", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: {
      tools: [],
      unlisted: [{ server: "github", binding_id: BINDING_ID, code: "UPSTREAM_UNAVAILABLE", message: UNREADABLE }],
    },
    calls: [],
  };
  assert.deepEqual(await needed(stub, { profile: PROFILE_ID }), {
    needs: null,
    sentence: `Your GitHub is connected and chosen for this conversation, but its tools could not be listed just now: ${UNREADABLE}`,
  });
});

test("GitHub held but not chosen on a Zaru Web turn: not chosen, never not connected", async () => {
  const stub: Stub = { listed: ["web.search"], bindings: [BINDING_ID], calls: [] };
  assert.deepEqual(await needed(stub, { zaruTurn: true, contexts: {} }), {
    needs: CONNECTIONS,
    sentence: "Your GitHub is connected but not chosen for this conversation. Choose it under Context above the chat input.",
  });
});

test("GitHub with no binding: not connected", async () => {
  const stub: Stub = { listed: ["web.search"], bindings: [], calls: [] };
  assert.deepEqual(await needed(stub, CHOSEN_TURN), {
    needs: CONNECTIONS,
    sentence: "GitHub is not connected to Zaru. Connect it on the Connections page in Zaru Web.",
  });
  assert.deepEqual(stub.calls, ["listTools", "listServerBindings github"]);
});
