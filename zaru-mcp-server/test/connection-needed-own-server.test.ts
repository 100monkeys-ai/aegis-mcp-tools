// `zaru.connection.needed` for a person's own MCP server (AEGIS ADR-137 R1,
// R6, R8; ADR-158), arc `connection-needed-own-servers`:
//
// An own server's tools are never in the person's listing (`GET
// /v1/seal/tools`); they are listed only by `POST /v1/seal/context-tools`
// for a conversation that chooses one of its bindings (R8). Reading the
// person's listing alone, the answer was "hugging-face is not connected to
// Zaru. Connect it on the Connections page" to a person who holds a binding
// of it and chose it, whenever its listing failed (a 429 from the server,
// RATE_LIMIT_EXCEEDED). An own server is connected exactly when the person
// holds an active binding of it (`GET /v1/credentials`, the bindings the
// context listing dials); when it is chosen, its context listing says
// whether its tools are listed now and, when not, why (`unlisted`, R6). It
// is never answered "not connected" while a binding exists, and its page is
// `/vault/mcp-servers`, never `/vault/connections`.
//
// The orchestrator is a stub: the test never reaches the network.
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  OrchestratorClient,
  OrchestratorInvokeError,
  type StaleContext,
  type UnlistedContext,
} from "../src/mcp/orchestrator-client.js";
import {
  createMcpServerForUser,
  type ContextChoices,
  type McpRequestContext,
} from "../src/mcp/streamable-http.js";
import type { ZaruUser } from "../src/middleware/auth.js";

const BINDING_ID = "f702bd35-24d0-42f6-9783-5dc361d48e84";
const OTHER_BINDING_ID = "0b6f3a2c-1d4e-4f5a-8b9c-7d6e5f4a3b2c";
const PROFILE_ID = "5f0c2d1e-8a3b-4c7d-9e6f-0a1b2c3d4e5f";
const LIMITING = "The 'hugging-face' server is limiting requests.";
const MCP_SERVERS_NEEDS = { family: "hugging-face", page: "/vault/mcp-servers" };

type Tool = { name: string; description: string; inputSchema: Record<string, unknown> };
const tool = (name: string): Tool => ({ name, description: name, inputSchema: { type: "object", properties: {} } });

interface Stub {
  /** The person's own listing: never an own server's tools. */
  listed: string[];
  /** The person's active own-server bindings of the asked server. */
  bindings: string[];
  /** The context listing's answer, or the error it throws. */
  context?: { tools: string[]; unlisted: UnlistedContext[]; stale?: StaleContext[] } | Error;
  calls: string[];
}

function stubClient(stub: Stub): OrchestratorClient {
  return {
    listTools: async () => {
      stub.calls.push("listTools");
      return stub.listed.map(tool);
    },
    listOwnServerBindings: async (_user: ZaruUser, server: string) => {
      stub.calls.push(`listOwnServerBindings ${server}`);
      return stub.bindings;
    },
    listContextTools: async (_user: ZaruUser, choice: unknown) => {
      stub.calls.push(`listContextTools ${JSON.stringify(choice)}`);
      if (stub.context instanceof Error) throw stub.context;
      const answer = stub.context ?? { tools: [], unlisted: [] };
      return { tools: answer.tools.map(tool), unlisted: answer.unlisted, stale: answer.stale ?? [] };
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
  const server = createMcpServerForUser(USER, new Set(), "connection-needed-own-server", stubClient(stub), context);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "connection-needed-own-server", version: "0" });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({
      name: "zaru.connection.needed",
      arguments: { family: "hugging-face" },
    })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
    assert.notEqual(result.isError, true, result.content[0]?.text);
    return JSON.parse(result.content[0]!.text);
  } finally {
    await client.close();
    await server.close();
  }
}

const CHOSEN_TURN: McpRequestContext = { zaruTurn: true, contexts: { "hugging-face": BINDING_ID } };

test("own server chosen, its listing refused RATE_LIMIT_EXCEEDED: connected, and why its tools are unavailable now", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: {
      tools: [],
      unlisted: [{ server: "hugging-face", binding_id: BINDING_ID, code: "RATE_LIMIT_EXCEEDED", message: LIMITING }],
    },
    calls: [],
  };
  const answer = await needed(stub, CHOSEN_TURN);
  assert.deepEqual(answer, {
    needs: null,
    sentence: `Your hugging-face is connected and chosen for this conversation, but its tools could not be listed just now: ${LIMITING}`,
  });
  assert.doesNotMatch(String(answer.sentence), /not connected/);
  assert.deepEqual(stub.calls, [
    "listTools",
    "listOwnServerBindings hugging-face",
    `listContextTools {"contexts":{"hugging-face":"${BINDING_ID}"}}`,
  ]);
});

test("own server chosen, the whole context listing refused 429: connected, with the relayed reason", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: new OrchestratorInvokeError(
      429,
      { error: { code: "RATE_LIMIT_EXCEEDED", message: LIMITING } },
      { retryAfter: "30" },
    ),
    calls: [],
  };
  const answer = await needed(stub, CHOSEN_TURN);
  assert.equal(answer.needs, null);
  assert.match(
    String(answer.sentence),
    /^Your hugging-face is connected and chosen for this conversation, but its tools could not be listed just now: /,
  );
  assert.doesNotMatch(String(answer.sentence), /not connected/);
});

// Arc own-servers-antifragile (b): a server limiting requests after a good
// listing is answered from that listing, named stale with its age and code;
// connection.needed says so, never a plain "connected" that hides the blip.
test("own server chosen, answered from its last good listing: connected, and that its listing is stale and why", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: {
      tools: ["hugging-face.hf_whoami"],
      unlisted: [],
      stale: [
        {
          server: "hugging-face",
          binding_id: BINDING_ID,
          age_seconds: 420,
          code: "RATE_LIMIT_EXCEEDED",
          message: LIMITING,
          retry_after_seconds: 30,
        },
      ],
    },
    calls: [],
  };
  assert.deepEqual(await needed(stub, CHOSEN_TURN), {
    needs: null,
    sentence: `Your hugging-face is connected and chosen for this conversation. Its tools are offered from its listing of 7 minutes ago, because listing it now failed: ${LIMITING} (RATE_LIMIT_EXCEEDED). It asked not to be asked again for 30 seconds.`,
  });
});

test("own server chosen and listed: connected and chosen", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: { tools: ["hugging-face.hf_whoami"], unlisted: [] },
    calls: [],
  };
  assert.deepEqual(await needed(stub, CHOSEN_TURN), {
    needs: null,
    sentence: "Your hugging-face is connected and chosen for this conversation.",
  });
});

test("own server held but not chosen on a Zaru Web turn: not chosen, and its page is /vault/mcp-servers", async () => {
  const choices: Array<ContextChoices | undefined> = [undefined, {}, { "hugging-face": null }, { github: OTHER_BINDING_ID }];
  for (const contexts of choices) {
    const stub: Stub = { listed: ["web.search"], bindings: [BINDING_ID], calls: [] };
    const answer = await needed(stub, contexts === undefined ? { zaruTurn: true } : { zaruTurn: true, contexts });
    assert.deepEqual(
      answer,
      {
        needs: MCP_SERVERS_NEEDS,
        sentence:
          "Your hugging-face is connected but not chosen for this conversation. Choose it under Context above the chat input.",
      },
      JSON.stringify(contexts),
    );
  }
});

test("own server with no binding: not connected, added on /vault/mcp-servers, never the Connections page", async () => {
  const stub: Stub = { listed: ["web.search"], bindings: [], calls: [] };
  assert.deepEqual(await needed(stub, CHOSEN_TURN), {
    needs: MCP_SERVERS_NEEDS,
    sentence: "hugging-face is not connected to Zaru. Add it on the MCP servers page in Zaru Web.",
  });
});

test("own server on a chosen profile whose listing refused it: connected, and why", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: {
      tools: [],
      unlisted: [{ server: "hugging-face", binding_id: BINDING_ID, code: "RATE_LIMIT_EXCEEDED", message: LIMITING }],
    },
    calls: [],
  };
  assert.deepEqual(await needed(stub, { profile: PROFILE_ID }), {
    needs: null,
    sentence: `Your hugging-face is connected and chosen for this conversation, but its tools could not be listed just now: ${LIMITING}`,
  });
});

test("own server on a chosen profile that does not name it: the profile does not allow it", async () => {
  const stub: Stub = {
    listed: ["web.search"],
    bindings: [BINDING_ID],
    context: { tools: ["github.list_issues"], unlisted: [] },
    calls: [],
  };
  assert.deepEqual(await needed(stub, { profile: PROFILE_ID }), {
    needs: { family: "profile", page: `/vault/profiles/${PROFILE_ID}` },
    sentence:
      "The profile chosen for this conversation does not allow this. Change it on the profile's page in Zaru Web.",
  });
});

test("own server held, off a Zaru Web turn with nothing chosen: connected, listed only to a request that chooses it", async () => {
  const stub: Stub = { listed: ["web.search"], bindings: [BINDING_ID], calls: [] };
  assert.deepEqual(await needed(stub, {}), {
    needs: null,
    sentence:
      "Your hugging-face is connected to Zaru. Its tools are listed only to a request that chooses it in x-zaru-contexts.",
  });
});

test("listOwnServerBindings: GET /v1/credentials as the caller, the active own-server bindings of that server only", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const binding = (id: string, provider: string, status: string, serviceUrl: string | null) => ({
    id,
    provider,
    status,
    credential_type: "secret",
    metadata: serviceUrl === null ? {} : { service_url: serviceUrl },
  });
  const client = new OrchestratorClient({
    baseUrl: "http://orchestrator.test",
    fetchImpl: async (input, init) => {
      seen.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          credentials: [
            binding(BINDING_ID, "hugging-face", "active", "https://hf.co/mcp"),
            binding(OTHER_BINDING_ID, "hugging-face", "revoked", "https://hf.co/mcp"),
            binding("11111111-1111-4111-8111-111111111111", "hugging-face", "active", null),
            binding("22222222-2222-4222-8222-222222222222", "linear", "active", "https://linear.app/mcp"),
          ],
          count: 4,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  assert.deepEqual(await client.listOwnServerBindings(USER, "hugging-face"), [BINDING_ID]);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.url, "http://orchestrator.test/v1/credentials");
  assert.equal(seen[0]!.init?.method, "GET");
  assert.equal((seen[0]!.init?.headers as Record<string, string>).Authorization, `Bearer ${USER.token}`);
});

test("listOwnServerBindings: a refused read throws, so the tool answers that the connections could not be read", async () => {
  const client = new OrchestratorClient({
    baseUrl: "http://orchestrator.test",
    fetchImpl: async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }),
  });
  await assert.rejects(client.listOwnServerBindings(USER, "hugging-face"));
});
