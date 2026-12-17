import type { Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  isApiKey,
  type ZaruRequest,
  type ZaruUser,
} from "../middleware/auth.js";
import {
  CONNECTION_FAMILY,
  requestProfile,
  unlistedByFailure,
  failureToolResult,
  OrchestratorClient,
  STALE_META_KEY,
  type StaleContext,
  UNLISTED_META_KEY,
  type UnlistedContext,
  type ChosenProfileAnswer,
  type ConnectionNeeds,
  type OperatorEscalationAnswer,
} from "./orchestrator-client.js";
import {
  CONVERSATION_REFUSAL_MESSAGES,
  ZaruClient,
  VersionConflictError,
  type ZaruConversationsAnswer,
} from "../clients/zaru-client.js";
import {
  getZaruInit,
  appendMemoryToSystemPrompt,
  allowedModesFor,
} from "../prompts/index.js";
import { searchDocs } from "../docs/index.js";
import { logError, logWarn } from "../logging.js";
import { SERVER_INFO } from "./server-info.js";

const orchestratorClient = new OrchestratorClient();

// Zaru User Memory client (ADR-118). Constructed once at module init from
// `ZARU_CLIENT_URL`. If the env var is missing we surface a clear error and
// still construct the client against its default `http://localhost:3000`
// fallback — the per-call HTTP errors will then localize the failure rather
// than blocking module import on a config drift.
if (!process.env.ZARU_CLIENT_URL) {
  logWarn("config.missing_env", {
    var: "ZARU_CLIENT_URL",
    impact:
      "Zaru User Memory (zaru.memory.get/set, system-prompt injection) will fail until configured",
  });
}
const zaruClient = new ZaruClient();

/**
 * Extract an array of script DTOs from an `aegis.script.list` tool result.
 *
 * The SEAL-gateway wraps orchestrator responses in an MCP tool-call envelope:
 *   `{ content: [{ type: "text", text: "<JSON string>" }], isError: false }`
 * — where the `text` holds the JSON-serialized array returned by the
 * orchestrator's `GET /v1/scripts` endpoint. We also tolerate direct arrays
 * and `{type: "json"}` envelopes in case upstream shapes change.
 */
export function extractScriptsArray(
  result: unknown,
): Array<{ id: string; name: string }> {
  if (Array.isArray(result)) {
    return result as Array<{ id: string; name: string }>;
  }
  if (!result || typeof result !== "object") {
    return [];
  }
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.content) && r.content[0]) {
    const first = r.content[0] as Record<string, unknown>;
    if (first.type === "text" && typeof first.text === "string") {
      try {
        const parsed = JSON.parse(first.text);
        if (Array.isArray(parsed)) {
          return parsed as Array<{ id: string; name: string }>;
        }
      } catch {
        // fall through — not valid JSON, return empty
      }
    }
    if (
      first.type === "json" &&
      first.json &&
      Array.isArray(first.json as unknown)
    ) {
      return first.json as Array<{ id: string; name: string }>;
    }
  }
  return [];
}

/**
 * Dispatch `zaru.script.save` / `zaru.script.run` onto the orchestrator via the
 * SEAL-gateway `aegis.script.*` native tools.
 *
 * `zaru.script.save` is a thin pass-through to `aegis.script.save`.
 * `zaru.script.run` loads the script DTO (by `id` or by `name` via
 * `aegis.script.list` + exact-match resolution) and returns it to the LLM so
 * the caller can execute the `code` field via `zaru.execute_typescript`.
 *
 * Exported for unit testing.
 */
export async function handleZaruScriptTool(
  client: Pick<OrchestratorClient, "invokeTool">,
  user: ZaruUser,
  name: "zaru.script.save" | "zaru.script.run",
  args: unknown,
  requestId?: string,
  conversationId?: string,
  profile?: string,
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError: boolean;
}> {
  // Each orchestrator call is a tools/call made in the request's
  // conversation, so it names it, and its profile, as the generic forward
  // does.
  const context = { requestId, conversationId, profile };
  if (name === "zaru.script.save") {
    const result = await client.invokeTool(
      user,
      "aegis.script.save",
      (args as Record<string, unknown>) ?? {},
      null,
      context,
    );
    return normalizeToolResult(result);
  }

  // zaru.script.run
  const a = (args as Record<string, unknown>) ?? {};
  const scriptId = typeof a.id === "string" ? a.id : undefined;
  const scriptName = typeof a.name === "string" ? a.name : undefined;

  if (!scriptId && !scriptName) {
    return normalizeToolResult({
      isError: true,
      content: [
        {
          type: "text",
          text: "zaru.script.run requires either 'id' or 'name' to look up the script.",
        },
      ],
    });
  }

  let resolvedId = scriptId;
  if (!resolvedId && scriptName) {
    const listResult = await client.invokeTool(
      user,
      "aegis.script.list",
      { q: scriptName },
      null,
      context,
    );
    // A refused or failed list is the answer, not an empty list: read as
    // one, it would say "No saved script named" for a refusal.
    if (
      listResult &&
      typeof listResult === "object" &&
      (listResult as Record<string, unknown>).isError === true
    ) {
      return normalizeToolResult(listResult);
    }
    const scripts = extractScriptsArray(listResult);
    const matches = scripts.filter(
      (s) => s.name?.toLowerCase() === scriptName.toLowerCase(),
    );
    if (matches.length === 0) {
      return normalizeToolResult({
        isError: true,
        content: [
          {
            type: "text",
            text: `No saved script named "${scriptName}".`,
          },
        ],
      });
    }
    if (matches.length > 1) {
      return normalizeToolResult({
        isError: true,
        content: [
          {
            type: "text",
            text: `Multiple saved scripts match "${scriptName}". Specify by id instead: ${matches
              .map((m) => m.id)
              .join(", ")}.`,
          },
        ],
      });
    }
    resolvedId = matches[0].id;
  }

  const scriptResult = await client.invokeTool(
    user,
    "aegis.script.get",
    { id: resolvedId },
    null,
    context,
  );
  return normalizeToolResult(scriptResult);
}

function normalizeToolResult(result: unknown): {
  content: Array<{ type: string; text: string }>;
  isError: boolean;
} {
  if (
    result &&
    typeof result === "object" &&
    (("content" in (result as Record<string, unknown>) &&
      Array.isArray((result as Record<string, unknown>).content)) ||
      "structuredContent" in (result as Record<string, unknown>))
  ) {
    return result as {
      content: Array<{ type: string; text: string }>;
      isError: boolean;
    };
  }

  return {
    content: [
      {
        type: "text",
        text:
          typeof result === "string" ? result : JSON.stringify(result, null, 2),
      },
    ],
    isError: false,
  };
}

/**
 * Fetch the user's Zaru User Memory (ADR-118) and append it to the
 * `system_prompt` of an already-resolved `ZaruInitResponse`. If the
 * fetch fails (network / zaru-client unreachable) the prompt is
 * returned unchanged and a warning is logged — memory injection
 * MUST NOT block session init.
 *
 * Exported for unit testing. The `client` parameter accepts any object
 * with a `getMemory(user)` method so tests can inject a fake without
 * standing up a real `ZaruClient`. The `logger` parameter defaults to
 * `console` and exists so tests can capture warnings.
 */
export async function injectMemoryIntoInit<T extends { system_prompt: string }>(
  client: Pick<ZaruClient, "getMemory">,
  user: ZaruUser,
  init: T,
  logger: Pick<Console, "warn"> = console,
): Promise<T> {
  try {
    const memory = await client.getMemory(user);
    return {
      ...init,
      system_prompt: appendMemoryToSystemPrompt(init.system_prompt, memory),
    };
  } catch (error) {
    logger.warn(
      "[zaru-mcp-server] failed to fetch Zaru User Memory — proceeding without injection:",
      error instanceof Error ? error.message : error,
    );
    return init;
  }
}

/**
 * Dispatch `zaru.memory.get` — fetch the user's Zaru User Memory record
 * (ADR-118) and wrap it in the standard MCP tool-call envelope. Errors
 * are surfaced as structured tool errors rather than thrown so the LLM
 * can react.
 *
 * Exported for unit testing.
 */
export async function handleZaruMemoryGet(
  client: Pick<ZaruClient, "getMemory">,
  user: ZaruUser,
  logger: Pick<Console, "error"> = console,
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError: boolean;
}> {
  try {
    const memory = await client.getMemory(user);
    return normalizeToolResult(memory);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "zaru.memory.get failed";
    logger.error("[zaru.memory.get] failed:", message);
    return {
      content: [{ type: "text", text: JSON.stringify({ error: message }) }],
      isError: true,
    };
  }
}

/**
 * Dispatch `zaru.memory.set` — replace the user's Zaru User Memory
 * (ADR-118) with optimistic concurrency on `version`. On
 * `VersionConflictError` we return a structured tool error containing
 * the server's current `{ content, version, updated_at }` so the LLM
 * can re-read, merge, and retry. All other failure modes (missing
 * args, network error, generic upstream error) produce structured
 * tool errors rather than throwing.
 *
 * Exported for unit testing.
 */
export async function handleZaruMemorySet(
  client: Pick<ZaruClient, "setMemory">,
  user: ZaruUser,
  args: unknown,
  logger: Pick<Console, "error"> = console,
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError: boolean;
}> {
  const a = (args as Record<string, unknown>) ?? {};
  const content = typeof a.content === "string" ? a.content : undefined;
  const version = typeof a.version === "number" ? a.version : undefined;
  if (content === undefined || version === undefined) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error:
              "zaru.memory.set requires both 'content' (string) and 'version' (number from the latest zaru.memory.get).",
          }),
        },
      ],
      isError: true,
    };
  }
  try {
    const updated = await client.setMemory(user, content, version);
    return normalizeToolResult(updated);
  } catch (error) {
    if (error instanceof VersionConflictError) {
      // Structured conflict so the LLM can re-read, merge, retry.
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: "version_conflict",
              message:
                "Memory was updated by another writer. Re-read, merge your update into the new content, and retry with the new version.",
              current: error.current,
            }),
          },
        ],
        isError: true,
      };
    }
    const message =
      error instanceof Error ? error.message : "zaru.memory.set failed";
    logger.error("[zaru.memory.set] failed:", message);
    return {
      content: [{ type: "text", text: JSON.stringify({ error: message }) }],
      isError: true,
    };
  }
}

/**
 * The header Zaru Web's MCP connection sends on every request it makes for
 * a turn of the companion (`zaru-client` 60db5a3). A request carrying it is
 * part of a turn, and `zaru.chat` is refused on it, so a turn can never start
 * another turn (Zaru ADR-0049 D6).
 */
export const ZARU_TURN_HEADER = "x-zaru-turn";

/**
 * Whether a request carries `x-zaru-turn`, from the header's value as the
 * entrypoint reads it: Express's `req.headers[...]` (absent is `undefined`)
 * or the Fetch API's `headers.get(...)` (absent is `null`). Presence is what
 * counts, whatever the value.
 */
export function carriesZaruTurn(
  headerValue: string | string[] | null | undefined,
): boolean {
  return headerValue !== undefined && headerValue !== null;
}

/** The modes a turn may run in through `zaru.chat` (Zaru ADR-0049 D6). */
export const ZARU_CHAT_MODES = ["chat", "agentic", "workflow", "execute"];

/** The most characters `message` may hold (Zaru ADR-0049 D7). */
export const ZARU_CHAT_MAX_MESSAGE_CHARS = 32768;

/** The listing of `zaru.chat`, D1's input schema (Zaru ADR-0049). */
export const ZARU_CHAT_TOOL = {
  name: "zaru.chat",
  description: `Run one turn of the Zaru companion on Zaru's own model, in one of your stored Zaru Web conversations, and return its answer. The turn is the same one the chat page at ask.myzaru.com runs: the companion's prompt, your memory, and the tools of the mode; the conversation is stored with your others, listed on the page and continued there or here.

Send \`message\`. Pass \`conversation_id\` to continue a conversation begun on the page or by an earlier call; without it a new conversation is started and its id returned. Pass \`mode\` (chat, agentic, workflow or execute) to run the turn in that mode; without it the conversation's stored mode is used, or chat for a new one.

One call answers within the minute an MCP client waits: a turn still running at 50 seconds returns status "running" and goes on in Zaru Web, its answer stored in the conversation when it ends; outside chat mode no time limit ends a turn, and in chat mode a turn still working at 40 seconds moves the conversation to agentic and goes on there. In agentic mode, when the answer carries goal (set by a turn that created or ran an agent), Zaru judges the work after the call has answered and continues it by itself while the goal is not met and its bounds allow: send no "keep going"; wait, and read the goal's state with aegis.goal.status where it is listed. Otherwise, send your next message in the same conversation to continue. status is "running" while the turn goes on in Zaru Web and "incomplete" when it ended before its end; whether the work is done is the goal's state: open, then met, cannot_be_met, exhausted, expired, superseded, stopped or cancelled. To stop the work, call aegis.goal.cancel with the goal's goal_id where it is listed. A tool call that needs approval comes back with outcome "approval_pending" and its approval_id, for the person to answer on Zaru Web. A mode switch the companion asks for is returned as mode_switch_requested and not applied.

Returns { conversation_id, status, answer, tool_calls, model, mode, mode_switch_requested?, usage?, goal? }, goal being { goal_id, statement, state, rounds, verdicts } when the turn holds an open goal, each verdict { round, score, confidence, outcome, reasoning } with round the round it judged. A refusal is an error whose text is { error, message }, the error one of unauthorized, conversation_not_found, conversation_archived, active_execution_exists, mode_not_available, inference_unavailable, turn_failed.`,
  inputSchema: {
    type: "object",
    properties: {
      message: {
        type: "string",
        minLength: 1,
        maxLength: ZARU_CHAT_MAX_MESSAGE_CHARS,
        description: "Your message for this turn.",
      },
      conversation_id: {
        type: "string",
        format: "uuid",
        description:
          "A conversation of yours to continue, begun on the page or through this tool. Absent: a new conversation is started.",
      },
      mode: {
        type: "string",
        enum: ZARU_CHAT_MODES,
        description:
          "The conversation mode of this turn. Absent: the conversation's stored mode, or chat for a new conversation. A different mode changes the conversation's mode.",
      },
    },
    required: ["message"],
  },
};

type ZaruChatResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
};

function zaruChatRefusal(refusal: {
  error: string;
  message: string;
}): ZaruChatResult {
  return {
    content: [{ type: "text", text: JSON.stringify(refusal) }],
    isError: true,
  };
}

/**
 * Dispatch `zaru.chat` (Zaru ADR-0049): one turn of the companion, run by
 * Zaru Web's `POST /api/chat/turn` with the caller's own token. Answered
 * here and never forwarded to the orchestrator.
 *
 * - On a request carrying `x-zaru-turn` (`inTurn`) the call is refused with
 *   `mode_not_available` before any fetch: `zaru.chat` is in no mode's tools
 *   (D6), and a turn must not start another.
 * - Zaru Web's 2xx answer, D1's output object, is returned as one text item
 *   and as `structuredContent`.
 * - A refusal is returned as a tool error whose text is its `{ error,
 *   message }`.
 * - Zaru Web unreachable, or answering a 2xx that is not a JSON object, is a
 *   tool error with `turn_failed`.
 *
 * Exported for unit testing.
 */
export async function handleZaruChat(
  client: Pick<ZaruClient, "chat">,
  user: ZaruUser,
  args: unknown,
  inTurn: boolean,
): Promise<ZaruChatResult> {
  if (inTurn) {
    return zaruChatRefusal({
      error: "mode_not_available",
      message:
        "zaru.chat is in no mode's tools: a turn of the companion cannot start another turn (the request carries x-zaru-turn).",
    });
  }

  const a = (args as Record<string, unknown>) ?? {};
  try {
    const answer = await client.chat(user, {
      message: a.message,
      conversationId: a.conversation_id,
      mode: a.mode,
    });
    if (!answer.ok) {
      logWarn("zaru.chat.refused", {
        upstream_status: answer.status,
        code: answer.refusal.error,
      });
      return zaruChatRefusal(answer.refusal);
    }
    return {
      content: [{ type: "text", text: JSON.stringify(answer.output) }],
      structuredContent: answer.output,
      isError: false,
    };
  } catch (error) {
    logError("zaru.chat.failed", {
      error: error instanceof Error ? error : { message: String(error) },
    });
    return zaruChatRefusal({
      error: "turn_failed",
      message: `Zaru Web could not run the turn: ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
  }
}

// ---------------------------------------------------------------------------
// zaru.conversations.* (Zaru ADR-0059 C1, C2, C6): the person's own Zaru
// conversations, read through Zaru Web's read-only routes with the caller's
// own token, answered here and never forwarded to the orchestrator.
// ---------------------------------------------------------------------------

/** C1's bounds (numbers nobody measured; the record carries them). */
export const CONVERSATIONS_LIMIT = { min: 1, max: 50, default: 20 } as const;
export const CONVERSATION_PAGE_SIZE = { min: 1, max: 100, default: 50 } as const;
export const CONVERSATIONS_QUERY_LENGTH = { min: 3, max: 200 } as const;

const CONVERSATIONS_REFUSAL_LIST =
  "A refusal is an error whose text is { error, message }, the error one of";

/** The listing of `zaru.conversations.list`, C1's input schema. */
export const ZARU_CONVERSATIONS_LIST_TOOL = {
  name: "zaru.conversations.list",
  description: `List this person's own Zaru conversations with you, newest first by their last message: the ones held on Zaru and the ones held through their other apps. Returns { conversations: [{ id, title, mode, updated_at, message_count, archived, current }], more }; current is true for the conversation this call is made in, and more is true when there are more than were returned. Read one with zaru.conversations.read. ${CONVERSATIONS_REFUSAL_LIST} unauthorized, invalid_request, unavailable.`,
  inputSchema: {
    type: "object",
    properties: {
      limit: {
        type: "integer",
        minimum: CONVERSATIONS_LIMIT.min,
        maximum: CONVERSATIONS_LIMIT.max,
        default: CONVERSATIONS_LIMIT.default,
        description: `How many conversations to return, ${CONVERSATIONS_LIMIT.min} to ${CONVERSATIONS_LIMIT.max}. Absent: ${CONVERSATIONS_LIMIT.default}.`,
      },
    },
  },
};

/** The listing of `zaru.conversations.read`, C1's input schema. */
export const ZARU_CONVERSATIONS_READ_TOOL = {
  name: "zaru.conversations.read",
  description: `Read one of this person's own Zaru conversations with you, a page of messages at a time, oldest first. Returns { conversation: { id, title, mode, updated_at }, messages, next_cursor }. Each message is { id, role, text, created_at } for something the person or you said (a message the person sent through another app carries channel "api"; a text cut at 4,000 characters carries truncated: true), or { id, role: "tool_call", tool, outcome, created_at } for a tool you called, outcome ok, error or aborted; tool arguments and results are not returned. Pass next_cursor as cursor to read the next page; it is null at the end. The conversation this call is made in is refused with current_conversation: it is already in front of you. ${CONVERSATIONS_REFUSAL_LIST} unauthorized, conversation_not_found, current_conversation, invalid_request, unavailable.`,
  inputSchema: {
    type: "object",
    properties: {
      conversation_id: {
        type: "string",
        format: "uuid",
        description:
          "The conversation to read: an id from zaru.conversations.list or zaru.conversations.search.",
      },
      cursor: {
        type: "string",
        description:
          "The next_cursor of the page read before. Absent: the conversation's first page.",
      },
      page_size: {
        type: "integer",
        minimum: CONVERSATION_PAGE_SIZE.min,
        maximum: CONVERSATION_PAGE_SIZE.max,
        default: CONVERSATION_PAGE_SIZE.default,
        description: `How many stored messages to read, ${CONVERSATION_PAGE_SIZE.min} to ${CONVERSATION_PAGE_SIZE.max}. Absent: ${CONVERSATION_PAGE_SIZE.default}.`,
      },
    },
    required: ["conversation_id"],
  },
};

/** The listing of `zaru.conversations.search`, C1's input schema. */
export const ZARU_CONVERSATIONS_SEARCH_TOOL = {
  name: "zaru.conversations.search",
  description: `Find this person's own Zaru conversations with you that mention some words: a literal, case-insensitive match of the whole query over conversation titles and the text of what the person and you said, newest first. Returns { hits: [{ conversation_id, title, message_id, role, created_at, snippet, current }], more }; message_id is null for a match in a title, snippet is up to 200 characters around the match, and current is true for the conversation this call is made in. Read a hit's conversation with zaru.conversations.read. ${CONVERSATIONS_REFUSAL_LIST} unauthorized, invalid_request, unavailable.`,
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        minLength: CONVERSATIONS_QUERY_LENGTH.min,
        maxLength: CONVERSATIONS_QUERY_LENGTH.max,
        description: `The words to find, matched as written, ${CONVERSATIONS_QUERY_LENGTH.min} to ${CONVERSATIONS_QUERY_LENGTH.max} characters.`,
      },
      limit: {
        type: "integer",
        minimum: CONVERSATIONS_LIMIT.min,
        maximum: CONVERSATIONS_LIMIT.max,
        default: CONVERSATIONS_LIMIT.default,
        description: `How many hits to return, ${CONVERSATIONS_LIMIT.min} to ${CONVERSATIONS_LIMIT.max}. Absent: ${CONVERSATIONS_LIMIT.default}.`,
      },
    },
    required: ["query"],
  },
};

type ConversationsResult = ZaruChatResult;

function invalidConversationsRequest(message: string): ConversationsResult {
  return zaruChatRefusal({ error: "invalid_request", message });
}

/**
 * An optional whole-number argument within its bounds: `undefined` when
 * absent, the number when it fits, else the refusal sentence.
 */
function boundedIntegerArgument(
  value: unknown,
  name: string,
  bounds: { min: number; max: number },
): { value?: number } | { error: string } {
  if (value === undefined || value === null) return {};
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < bounds.min ||
    value > bounds.max
  ) {
    return {
      error: `${name} must be a whole number from ${bounds.min} to ${bounds.max}.`,
    };
  }
  return { value };
}

/**
 * Run one conversation read: C1's output on success, as one text item and as
 * `structuredContent`; Zaru Web's refusal as a tool error whose text is its
 * `{ error, message }`; Zaru Web unreachable, or a 2xx that is not a JSON
 * object, as `unavailable`.
 */
async function answerConversationsRead(
  tool: string,
  read: () => Promise<ZaruConversationsAnswer>,
): Promise<ConversationsResult> {
  try {
    const answer = await read();
    if (!answer.ok) {
      logWarn("zaru.conversations.refused", {
        tool_name: tool,
        upstream_status: answer.status,
        code: answer.refusal.error,
      });
      return zaruChatRefusal(answer.refusal);
    }
    return {
      content: [{ type: "text", text: JSON.stringify(answer.output) }],
      structuredContent: answer.output,
      isError: false,
    };
  } catch (error) {
    logError("zaru.conversations.failed", {
      tool_name: tool,
      error: error instanceof Error ? error : { message: String(error) },
    });
    return zaruChatRefusal({
      error: "unavailable",
      message: CONVERSATION_REFUSAL_MESSAGES.unavailable,
    });
  }
}

/**
 * Dispatch `zaru.conversations.list` (Zaru ADR-0059 C1). `currentConversation`
 * is the request's `x-zaru-conversation`, passed to Zaru Web as `current`
 * only when the request carried it (C6). Exported for unit testing.
 */
export async function handleZaruConversationsList(
  client: Pick<ZaruClient, "listConversations">,
  user: ZaruUser,
  args: unknown,
  currentConversation?: string,
): Promise<ConversationsResult> {
  const a = (args as Record<string, unknown>) ?? {};
  const limit = boundedIntegerArgument(a.limit, "limit", CONVERSATIONS_LIMIT);
  if ("error" in limit) return invalidConversationsRequest(limit.error);
  return answerConversationsRead(ZARU_CONVERSATIONS_LIST_TOOL.name, () =>
    client.listConversations(user, {
      limit: limit.value,
      current: currentConversation,
    }),
  );
}

/** Dispatch `zaru.conversations.read` (C1, C6, C8). Exported for unit testing. */
export async function handleZaruConversationsRead(
  client: Pick<ZaruClient, "readConversation">,
  user: ZaruUser,
  args: unknown,
  currentConversation?: string,
): Promise<ConversationsResult> {
  const a = (args as Record<string, unknown>) ?? {};
  if (typeof a.conversation_id !== "string" || !BINDING_ID.test(a.conversation_id)) {
    return invalidConversationsRequest(
      "conversation_id must be a conversation id (a UUID).",
    );
  }
  if (a.cursor !== undefined && a.cursor !== null && (typeof a.cursor !== "string" || a.cursor === "")) {
    return invalidConversationsRequest(
      "cursor must be the next_cursor of the page read before.",
    );
  }
  const pageSize = boundedIntegerArgument(
    a.page_size,
    "page_size",
    CONVERSATION_PAGE_SIZE,
  );
  if ("error" in pageSize) return invalidConversationsRequest(pageSize.error);
  const conversationId = a.conversation_id;
  const cursor = typeof a.cursor === "string" ? a.cursor : undefined;
  return answerConversationsRead(ZARU_CONVERSATIONS_READ_TOOL.name, () =>
    client.readConversation(user, {
      conversationId,
      cursor,
      pageSize: pageSize.value,
      current: currentConversation,
    }),
  );
}

/** Dispatch `zaru.conversations.search` (C1, C6). Exported for unit testing. */
export async function handleZaruConversationsSearch(
  client: Pick<ZaruClient, "searchConversations">,
  user: ZaruUser,
  args: unknown,
  currentConversation?: string,
): Promise<ConversationsResult> {
  const a = (args as Record<string, unknown>) ?? {};
  if (
    typeof a.query !== "string" ||
    a.query.length < CONVERSATIONS_QUERY_LENGTH.min ||
    a.query.length > CONVERSATIONS_QUERY_LENGTH.max
  ) {
    return invalidConversationsRequest(
      `query must be ${CONVERSATIONS_QUERY_LENGTH.min} to ${CONVERSATIONS_QUERY_LENGTH.max} characters.`,
    );
  }
  const limit = boundedIntegerArgument(a.limit, "limit", CONVERSATIONS_LIMIT);
  if ("error" in limit) return invalidConversationsRequest(limit.error);
  const query = a.query;
  return answerConversationsRead(ZARU_CONVERSATIONS_SEARCH_TOOL.name, () =>
    client.searchConversations(user, {
      query,
      limit: limit.value,
      current: currentConversation,
    }),
  );
}

/** D3's code: six decimal digits (Zaru ADR-0050). */
export const OPERATOR_CODE_PATTERN = "^[0-9]{6}$";
const OPERATOR_CODE = new RegExp(OPERATOR_CODE_PATTERN);

/**
 * The listing of `zaru.operator.escalate` (Zaru ADR-0050 D3): listed to every
 * API-key caller, since only an API key can hold an escalation (AEGIS ADR-129
 * D11) and the server cannot tell an operator's key from anyone else's before
 * the orchestrator answers.
 */
export const ZARU_OPERATOR_ESCALATE_TOOL = {
  name: "zaru.operator.escalate",
  description: `Escalate this connection to the AEGIS operator tools with the one-time code an operator generates on Zaru Web's operator page (ask.myzaru.com, in the stepped-up operator session). Ask the person for the six-digit code shown on that page and pass it as \`code\`; never guess or invent a code: a wrong code counts against the person's code, and enough wrong attempts invalidate it.

The code is valid once and only for a few minutes after it is generated. The escalation is held by the API key this connection presents and lasts until \`expires_at\` (30 minutes by default); list the tools again to see the operator tools, and call zaru.operator.release to end it early. Only an operator's own API key, created from their consumer session, can be escalated.

Returns { aegis_role, expires_at }. A refusal is an error whose text is { error, message }, the error one of invalid_code, code_expired, escalation_requires_api_key, orchestrator_unavailable.`,
  inputSchema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        pattern: OPERATOR_CODE_PATTERN,
        description:
          "The six-digit code shown on Zaru Web's operator page, exactly as the person gives it.",
      },
    },
    required: ["code"],
  },
};

/**
 * The listing of `zaru.operator.release` (Zaru ADR-0050 D4): listed only
 * while the presenting key holds an escalation (D5).
 */
export const ZARU_OPERATOR_RELEASE_TOOL = {
  name: "zaru.operator.release",
  description: `End this connection's operator escalation now, instead of at its expiry. The operator tools leave the tool list at the next listing; a call that arrives after the end is refused by AEGIS.

Returns { ended_at }. A refusal is an error whose text is { error, message }, the error one of escalation_not_found, orchestrator_unavailable.`,
  inputSchema: {
    type: "object",
    properties: {},
  },
};

type OperatorToolResult = {
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError: boolean;
};

function operatorToolResult(
  answer: OperatorEscalationAnswer,
  fields: string[],
): OperatorToolResult {
  if (!answer.ok) {
    // Relayed unchanged (Zaru ADR-0050, Update U1 and U2).
    return {
      content: [{ type: "text", text: JSON.stringify(answer.refusal) }],
      isError: true,
    };
  }
  const output: Record<string, unknown> = {};
  for (const field of fields) output[field] = answer.body[field];
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
    isError: false,
  };
}

/**
 * Dispatch `zaru.operator.escalate` (Zaru ADR-0050 D3): post the code to the
 * orchestrator with the caller's own token and return the escalation's role
 * and end, or the orchestrator's refusal unchanged. A code that is not six
 * decimal digits is refused `invalid_code` here and never sent, so it does
 * not count against the user's live codes (the record's Update U3).
 *
 * Exported for unit testing.
 */
export async function handleOperatorEscalate(
  client: Pick<OrchestratorClient, "redeemOperatorEscalation">,
  user: ZaruUser,
  args: unknown,
): Promise<OperatorToolResult> {
  const code = (args as Record<string, unknown> | undefined)?.code;
  if (typeof code !== "string" || !OPERATOR_CODE.test(code)) {
    return operatorToolResult(
      {
        ok: false,
        refusal: {
          error: "invalid_code",
          message:
            "The code is six decimal digits, exactly as Zaru Web's operator page shows it.",
        },
      },
      [],
    );
  }
  const answer = await client.redeemOperatorEscalation(user, code);
  if (!answer.ok) {
    logWarn("zaru.operator.escalate.refused", { code: answer.refusal.error });
  }
  return operatorToolResult(answer, ["aegis_role", "expires_at"]);
}

/**
 * Dispatch `zaru.operator.release` (Zaru ADR-0050 D4): end the escalation the
 * caller's key holds and return its end, or the orchestrator's refusal
 * unchanged.
 *
 * Exported for unit testing.
 */
export async function handleOperatorRelease(
  client: Pick<OrchestratorClient, "releaseOperatorEscalation">,
  user: ZaruUser,
): Promise<OperatorToolResult> {
  const answer = await client.releaseOperatorEscalation(user);
  if (!answer.ok) {
    logWarn("zaru.operator.release.refused", { code: answer.refusal.error });
  }
  return operatorToolResult(answer, ["ended_at"]);
}

/**
 * Tool calls that may carry an `attachments` array per ADR-113. Only clients
 * that declare the "chat-uploads" capability are permitted to forward
 * attachments to these tools — defence-in-depth on top of the orchestrator and
 * the Zaru web client gates.
 */
export const ATTACHMENT_CAPABLE_TOOLS: ReadonlySet<string> = new Set([
  "aegis.task.execute",
  "aegis.agent.generate",
  "aegis.execute.intent",
]);

/**
 * Returns true if a tool call payload includes a non-empty `attachments` field
 * — either at the top level or nested under `input` (the conventional shape
 * for `aegis.task.execute` / `aegis.agent.generate` / `aegis.execute.intent`).
 */
export function hasAttachments(args: unknown): boolean {
  if (!args || typeof args !== "object") return false;
  const a = args as Record<string, unknown>;
  if (Array.isArray(a.attachments) && a.attachments.length > 0) return true;
  const input = a.input;
  if (input && typeof input === "object") {
    const i = input as Record<string, unknown>;
    if (Array.isArray(i.attachments) && i.attachments.length > 0) return true;
  }
  const inputs = a.inputs;
  if (inputs && typeof inputs === "object") {
    const i = inputs as Record<string, unknown>;
    if (Array.isArray(i.attachments) && i.attachments.length > 0) return true;
  }
  return false;
}

/**
 * ADR-113 defence-in-depth predicate. Returns true when an MCP `tools/call`
 * payload carries attachments to an attachment-capable tool from a client
 * that has NOT declared the "chat-uploads" capability.
 *
 * All three conditions MUST hold to reject:
 *   1. The tool name is in `ATTACHMENT_CAPABLE_TOOLS`.
 *   2. The payload actually contains a non-empty `attachments` array.
 *   3. The caller has not declared `chat-uploads`.
 *
 * Calls without attachments — regardless of tool name or capability state —
 * MUST pass through. Locking external MCP clients out of normal use of
 * `aegis.agent.generate` / `aegis.task.execute` / `aegis.execute.intent`
 * was the regression this predicate is written to prevent.
 */
export function shouldRejectAttachments(
  toolName: string,
  args: unknown,
  capabilities: ReadonlySet<string>,
): boolean {
  return (
    ATTACHMENT_CAPABLE_TOOLS.has(toolName) &&
    hasAttachments(args) &&
    !capabilities.has("chat-uploads")
  );
}

/**
 * Resolve the canonical capability set for a tool call.
 *
 * Per the ADR-110 amendment / ADR-113 correction wave, `X-Zaru-Capabilities`
 * is the canonical capability transport. The `client.capabilities` array on
 * `zaru.init` / `zaru.mode` tool args remains for backward compatibility with
 * external MCP clients (Claude Code, Windsurf, etc.) that may not send the
 * header. Merge policy:
 *
 *   1. Header present and non-empty   → use header, ignore tool args.
 *   2. Header empty + args present    → use tool args (legacy fallback).
 *   3. Both empty                     → empty set (base prompts; gate rejects
 *                                        attachment-bearing requests).
 *
 * The header always wins when both are populated, so a future Zaru-internal
 * capability change only needs to update the header — `client.capabilities`
 * cannot drift it back into a degraded state.
 *
 * Exported for unit testing.
 */
export function resolveCapabilities(
  headerCapabilities: ReadonlySet<string>,
  argClientCapabilities: unknown,
): Set<string> {
  if (headerCapabilities.size > 0) {
    return new Set(headerCapabilities);
  }
  if (Array.isArray(argClientCapabilities)) {
    const out = new Set<string>();
    for (const c of argClientCapabilities) {
      if (typeof c === "string") {
        const t = c.trim().toLowerCase();
        if (t.length > 0) out.add(t);
      }
    }
    return out;
  }
  return new Set();
}

/**
 * Parse the `X-Zaru-Capabilities` HTTP header into a normalized capability
 * Set. The header is a comma-separated list (e.g. `chat-uploads,live,vibecode`).
 * Each token is trimmed and lowercased so that the canonical lowercase form
 * (matching ADR-113 / ADR-110 capability identifiers) is the only value the
 * gate ever sees. Missing, empty, or non-string headers yield an empty Set —
 * which the gate treats as "no capabilities declared".
 *
 * Exported for unit testing.
 */
export function parseCapabilitiesHeader(
  headerValue: string | string[] | undefined,
): Set<string> {
  const out = new Set<string>();
  if (!headerValue) return out;
  // Express may surface a repeated header as `string[]`; flatten to a single
  // comma-joined string before tokenizing.
  const raw = Array.isArray(headerValue) ? headerValue.join(",") : headerValue;
  for (const token of raw.split(",")) {
    const t = token.trim().toLowerCase();
    if (t.length > 0) out.add(t);
  }
  return out;
}

/**
 * The header carrying a conversation's chosen contexts: a JSON object naming,
 * for each remote server, the binding the person chose (its id), the
 * bindings (a non-empty list of distinct ids), or `null` for none (Zaru
 * ADR-0055 D20f). The orchestrator lists and calls that server's tools with the
 * chosen binding; the model never sees it (AEGIS ADR-132 S7, S8; Zaru
 * ADR-0055 D19b). Or, in place of the servers, one profile: the reserved key
 * `@profile` alone, naming one profile id (AEGIS ADR-140 D10, D12); a server
 * name never begins with `@`.
 */
export const ZARU_CONTEXTS_HEADER = "x-zaru-contexts";

/** A conversation's choices: server name to a binding id, a list of them, or `null` for none. */
export type ContextChoices = Record<string, string | string[] | null>;

/** The refusal of an `x-zaru-contexts` header of any other shape (AEGIS ADR-140 D12). */
export const CONTEXTS_HEADER_SHAPE =
  "x-zaru-contexts must be a JSON object naming one profile as @profile, or, for each server, a binding id, a list of binding ids, or null";

/**
 * The refusal of two profiles, of a profile beside servers' bindings, and of
 * any other `@` key (AEGIS ADR-140 D10).
 */
export const ONE_PROFILE_REFUSAL =
  "Choose one profile, or choose connections without a profile; not both.";

/** The reserved key naming the conversation's one profile. */
export const PROFILE_KEY = "@profile";

const BINDING_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Parse the `x-zaru-contexts` header: absent is no choice (`{}`); a JSON
 * object whose every value is a binding id (a UUID), a non-empty list of
 * binding ids with none named twice (compared without regard to case), or
 * `null` is the choices, kept as sent; `{"@profile": "<id>"}` alone is the
 * profile, its id kept as sent. A list under `@profile`, `@profile` beside any
 * other key, and any other key beginning with `@` are the refusal
 * `ONE_PROFILE_REFUSAL`; anything else is the refusal `CONTEXTS_HEADER_SHAPE`.
 * The entrypoints answer either 400.
 */
export function parseContextsHeader(
  headerValue: string | string[] | null | undefined,
): { contexts?: ContextChoices; profile?: string } | { error: string } {
  if (headerValue === undefined || headerValue === null) return {};
  if (Array.isArray(headerValue)) return { error: CONTEXTS_HEADER_SHAPE };
  let parsed: unknown;
  try {
    parsed = JSON.parse(headerValue);
  } catch {
    return { error: CONTEXTS_HEADER_SHAPE };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: CONTEXTS_HEADER_SHAPE };
  }
  const entries = Object.entries(parsed);
  const reserved = entries.filter(([key]) => key.startsWith("@"));
  if (reserved.length > 0) {
    const [key, profile] = reserved[0]!;
    if (key !== PROFILE_KEY || entries.length !== 1 || Array.isArray(profile)) {
      return { error: ONE_PROFILE_REFUSAL };
    }
    if (typeof profile !== "string" || !BINDING_ID.test(profile)) {
      return { error: CONTEXTS_HEADER_SHAPE };
    }
    return { profile };
  }
  const contexts: ContextChoices = {};
  for (const [server, choice] of entries) {
    if (choice === null) {
      contexts[server] = null;
    } else if (typeof choice === "string" && BINDING_ID.test(choice)) {
      contexts[server] = choice;
    } else if (
      Array.isArray(choice) &&
      choice.length > 0 &&
      choice.every((id) => typeof id === "string" && BINDING_ID.test(id)) &&
      new Set(choice.map((id: string) => id.toLowerCase())).size === choice.length
    ) {
      contexts[server] = choice as string[];
    } else {
      return { error: CONTEXTS_HEADER_SHAPE };
    }
  }
  return { contexts };
}

/** Whether the choices name at least one binding for any server. */
export function contextChosen(contexts: ContextChoices | undefined): boolean {
  return (
    contexts !== undefined &&
    Object.values(contexts).some(
      (choice) => typeof choice === "string" || (Array.isArray(choice) && choice.length > 0),
    )
  );
}

// Deny by default for a key (Zaru ADR-0071 D1, D3): a call on an API key
// reaches a connection only when a profile names it, the key's own or one
// the request names, or the request chooses its bindings. With neither, the
// key is listed no tool of any connection family: only the tools that need
// no connection (ADR-0069 D1: `web.*`, `aegis.*`) and this server's own.
// Whether the request is a key's is read from the credential it presented,
// never from `x-zaru-turn`, which changes nothing here.

/** The tool name prefixes that need no connection. */
const NO_CONNECTION_PREFIXES = ["aegis.", "web."] as const;

/**
 * The sentence a key that names no profile and chooses no binding is refused
 * with (Zaru ADR-0071 D1 (e)). One string: the listing, `zaru.connection.needed`
 * and `tools/call` all say it.
 */
export const KEY_REACHES_NONE =
  "This key reaches none of your connections. Choose a profile for it on the API keys page in Zaru Web, or name one in the request.";

/** A tool whose family is a connection. `aegis.*` and `web.*` are not. */
export function connectionBackedTool(name: string): boolean {
  return !NO_CONNECTION_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Whether a request on `user` is a key's, or an MCP connection's (Zaru
 * ADR-0088 O5), that reaches none of the person's connections.
 */
export function keyReachesNoConnection(user: ZaruUser, context: McpRequestContext): boolean {
  return (
    (isApiKey(user.token) || user.connection !== undefined) &&
    context.profile === undefined &&
    !contextChosen(context.contexts)
  );
}

/** `tools` less every tool of a connection family. The same test `tools/call` refuses on. */
function withoutConnectionTools<T extends { name: string }>(tools: T[]): T[] {
  return tools.filter((tool) => !connectionBackedTool(tool.name));
}

/**
 * The header naming the conversation a request was made in: one conversation
 * id (a UUID). It is forwarded unchanged in the signed payload's
 * `params._meta.conversation_id` on every `tools/call`, never in the
 * arguments, so an approval request names the conversation it was made in
 * (AEGIS ADR-126 Update of 2026-10-07 (2), clause 2; Zaru ADR-0058 D5f).
 */
export const ZARU_CONVERSATION_HEADER = "x-zaru-conversation";

/** The refusal of an `x-zaru-conversation` header that is not one UUID. */
export const CONVERSATION_HEADER_SHAPE =
  "x-zaru-conversation must be one conversation id (a UUID)";

/**
 * Parse the `x-zaru-conversation` header: absent is no conversation (`{}`);
 * one UUID is the conversation, kept exactly as sent; anything else,
 * repeated headers joined with a comma included, is the refusal
 * `CONVERSATION_HEADER_SHAPE`, which the entrypoints answer 400.
 */
export function parseConversationHeader(
  headerValue: string | string[] | null | undefined,
): { conversationId?: string } | { error: string } {
  if (headerValue === undefined || headerValue === null) return {};
  if (typeof headerValue !== "string" || !BINDING_ID.test(headerValue)) {
    return { error: CONVERSATION_HEADER_SHAPE };
  }
  return { conversationId: headerValue };
}

/** What a server learns from its request beyond the user and capabilities. */
export interface McpRequestContext {
  /** The request carries `x-zaru-turn` (see `carriesZaruTurn`). */
  zaruTurn?: boolean;
  /** The conversation's chosen contexts (`x-zaru-contexts`), if any. */
  contexts?: ContextChoices;
  /** The conversation's one chosen profile (`x-zaru-contexts`'s `@profile`), if any. */
  profile?: string;
  /** The conversation the request was made in (`x-zaru-conversation`), if any. */
  conversationId?: string;
}

// ---------------------------------------------------------------------------
// zaru.connection.needed (Zaru ADR-0070 D3 (a)): when a message needs a
// connection whose tools are not listed to the model, the model asks this
// server what is missing. The answer is computed from the person's own
// listing (Zaru ADR-0069 D2: a family's tools are in it exactly when the
// person holds a binding of it), the turn's `x-zaru-contexts` choice and its
// `@profile` (AEGIS ADR-140 D12): not connected, connected but not chosen, or
// not in the chosen profile. Only a Zaru Web turn (`x-zaru-turn`) chooses
// contexts; a remote client's call resolves the person's own binding with no
// choice (Zaru ADR-0069 D4), so off a turn a connected family needs nothing. `needs` is D1's shape, so Zaru Web renders the
// same connection card for this answer as for a refused call (D2). A
// person's own MCP server is never in the person's listing (AEGIS ADR-137
// R8): it is connected when the person holds a binding of it, and its
// context listing says why its tools are unavailable when they are
// (`heldServerNeeded`). It reads the listings and the person's bindings and
// nothing else, and changes nothing.
// ---------------------------------------------------------------------------

export const ZARU_CONNECTION_NEEDED_TOOL = {
  name: "zaru.connection.needed",
  description:
    "Find out what the person must connect or choose before a family of tools can be used, when no tool of that family is listed to you. Answers `needs` (the family and the Zaru Web page that resolves it) and one sentence saying what is missing; it changes nothing.",
  inputSchema: {
    type: "object",
    properties: {
      family: {
        type: "string",
        description:
          "The connection the message needs: mailbox, calendar, github, nuclear-notes, carbon-forge, or another connection's own name.",
      },
    },
    required: ["family"],
  },
} as const;

/** The refusal of a `family` that names no connection. */
export const CONNECTION_FAMILY_REFUSAL =
  "family must name one connection: mailbox, calendar, github, nuclear-notes, carbon-forge, or another connection's own name.";

/** The refusal when the person's connections could not be read. */
export const CONNECTION_READ_FAILED =
  "Zaru could not read the person's connections just now; say so in one sentence.";

/**
 * Each family's chosen-context key in `x-zaru-contexts`, the prefix of its
 * tools' names, and how a sentence names it when it is missing and when it
 * is the person's. A family not listed here is a server, named by itself.
 * Carbon Forge's server answers to two names while it is renamed (NN
 * ADR-0198, Update of 2026-10-21, R3 step 3): `nuclear-notes`, the name the
 * orchestrator lists today, and `carbon-forge`, the name it will list.
 */
const CONNECTION_FAMILIES: Readonly<
  Record<string, { contextKey: string; toolPrefix: string; absent: string; own: string }>
> = {
  mailbox: { contextKey: "imap", toolPrefix: "mail.", absent: "A mailbox", own: "Your mailbox" },
  calendar: { contextKey: "caldav", toolPrefix: "calendar.", absent: "A calendar", own: "Your calendar" },
  github: { contextKey: "github", toolPrefix: "github.", absent: "GitHub", own: "Your GitHub" },
  "nuclear-notes": {
    contextKey: "nuclear-notes",
    toolPrefix: "nuclear-notes.",
    absent: "Carbon Forge",
    own: "Your Carbon Forge",
  },
  "carbon-forge": {
    contextKey: "carbon-forge",
    toolPrefix: "carbon-forge.",
    absent: "Carbon Forge",
    own: "Your Carbon Forge",
  },
};

function connectionFamily(family: string) {
  return (
    CONNECTION_FAMILIES[family] ?? {
      contextKey: family,
      toolPrefix: `${family}.`,
      absent: family,
      own: `Your ${family}`,
    }
  );
}

/** What `zaru.connection.needed` answers: D1's `needs`, or null when nothing is missing, and one sentence. */
export interface ConnectionNeededAnswer {
  needs: ConnectionNeeds | null;
  sentence: string;
}

/**
 * The answer for `family`, from the person's listing and the turn's choice.
 * The family is checked first (`connectionNeededFamily`).
 */
export async function connectionNeeded(
  user: ZaruUser,
  family: string,
  client: OrchestratorClient,
  context: McpRequestContext,
): Promise<ConnectionNeededAnswer> {
  // A key with no profile and no binding chosen reaches none of the person's
  // connections, whatever they connected (Zaru ADR-0071 D1 (e), D3): it is
  // told to choose a profile, not that the family is connected. `x-zaru-turn`
  // changes nothing here.
  if (keyReachesNoConnection(user, context)) {
    return {
      needs: { family: "profile", page: "/vault/profiles" },
      sentence: KEY_REACHES_NONE,
    };
  }
  const named = connectionFamily(family);
  const ofFamily = (tools: Array<{ name: string }>) =>
    tools.some((tool) => tool.name.startsWith(named.toolPrefix));
  const connections = { family, page: "/vault/connections" };
  if (!ofFamily(await client.listTools(user, { profile: context.profile }))) {
    if (!Object.hasOwn(CONNECTION_FAMILIES, family)) {
      return heldServerNeeded(user, client, context, {
        server: family,
        toolPrefix: `${family}.`,
        own: `Your ${family}`,
        needs: { family, page: "/vault/mcp-servers" },
        notConnected: `${family} is not connected to Zaru. Add it on the MCP servers page in Zaru Web.`,
        unchosen: `Your ${family} is connected to Zaru. Its tools are listed only to a request that chooses it in x-zaru-contexts.`,
        bindings: () => client.listOwnServerBindings(user, family),
      });
    }
    // A family Zaru names whose tools are missing from the person's listing
    // is not connected only when no binding of it is held: a held one whose
    // credential could not be read just now is connected, and its listing
    // says why its tools are missing (arc `tools-vanish-until-reselect`).
    return heldServerNeeded(user, client, context, {
      server: named.contextKey,
      toolPrefix: named.toolPrefix,
      own: named.own,
      needs: connections,
      notConnected: `${named.absent} is not connected to Zaru. Connect it on the Connections page in Zaru Web.`,
      unchosen: `${named.own} is connected to Zaru, but its tools could not be listed just now. Ask again in a moment.`,
      bindings: () => client.listServerBindings(user, named.contextKey),
    });
  }
  const chosen = `${named.own} is connected and chosen for this conversation.`;
  if (context.profile !== undefined) {
    const allowed = (await client.listContextTools(user, { profile: context.profile })).tools;
    if (ofFamily(allowed)) return { needs: null, sentence: chosen };
    return profileRefuses(context.profile);
  }
  if (context.zaruTurn !== true) {
    return { needs: null, sentence: `${named.own} is connected to Zaru.` };
  }
  const choice = context.contexts?.[named.contextKey];
  const isChosen =
    typeof choice === "string" || (Array.isArray(choice) && choice.length > 0);
  if (isChosen) return { needs: null, sentence: chosen };
  return {
    needs: connections,
    sentence: `${named.own} is connected but not chosen for this conversation. Choose it under Context above the chat input.`,
  };
}

/** The answer when the chosen profile does not admit the family. */
function profileRefuses(profile: string): ConnectionNeededAnswer {
  return {
    needs: { family: "profile", page: `/vault/profiles/${profile}` },
    sentence:
      "The profile chosen for this conversation does not allow this. Change it on the profile's page in Zaru Web.",
  };
}

/** A family whose tools are missing from the person's listing, as `heldServerNeeded` reads it. */
interface HeldServer {
  /** Its contexts key, and the provider of its bindings. */
  server: string;
  toolPrefix: string;
  /** "Your GitHub". */
  own: string;
  needs: ConnectionNeeds;
  notConnected: string;
  /** The sentence off a Zaru Web turn with nothing chosen. */
  unchosen: string;
  /** The person's active bindings of it. */
  bindings: () => Promise<string[]>;
}

/**
 * The answer for a family whose tools are not in the person's listing. A
 * person's own MCP server (AEGIS ADR-137 R1, ADR-158) is never in it: its
 * tools are listed only by the context listing for a conversation that
 * chooses one of its bindings (R8). A family Zaru names is missing from it
 * when its credential could not be read just now. Either is connected
 * exactly when the person holds an active binding of it; and when it is
 * chosen, by a binding or a profile, its context listing says whether its
 * tools are listed now and, when they are not, why (`unlisted`, R6): a
 * server whose listing failed (a 429 from it, an unreadable credential) is
 * connected, never "not connected".
 */
async function heldServerNeeded(
  user: ZaruUser,
  client: OrchestratorClient,
  context: McpRequestContext,
  held: HeldServer,
): Promise<ConnectionNeededAnswer> {
  const { server } = held;
  const bindings = await held.bindings();
  if (bindings.length === 0) {
    return { needs: held.needs, sentence: held.notConnected };
  }
  const choice = context.contexts?.[server];
  const listingChoice =
    context.profile !== undefined
      ? { profile: context.profile }
      : typeof choice === "string" || (Array.isArray(choice) && choice.length > 0)
        ? { contexts: { [server]: choice } }
        : null;
  if (listingChoice === null) {
    if (context.zaruTurn !== true) {
      return { needs: null, sentence: held.unchosen };
    }
    return {
      needs: held.needs,
      sentence: `${held.own} is connected but not chosen for this conversation. Choose it under Context above the chat input.`,
    };
  }
  let tools: Array<{ name: string }>;
  let unlisted: UnlistedContext[];
  let stale: StaleContext[] = [];
  try {
    ({ tools, unlisted, stale } = await client.listContextTools(user, listingChoice));
  } catch (error) {
    tools = [];
    unlisted = unlistedByFailure(listingChoice, error);
  }
  const chosen = `${held.own} is connected and chosen for this conversation`;
  if (tools.some((tool) => tool.name.startsWith(held.toolPrefix))) {
    // Arc own-servers-antifragile (b): tools offered from the server's last
    // good listing are told so, with its age and why it was not listed now.
    const earlier = stale.find((entry) => entry.server === server);
    if (earlier !== undefined) {
      return {
        needs: null,
        sentence: `${chosen}. Its tools are offered from its listing of ${ageOf(earlier.age_seconds)}, because listing it now failed: ${earlier.message} (${earlier.code}).${waitSentence(earlier.retry_after_seconds)}`,
      };
    }
    return { needs: null, sentence: `${chosen}.` };
  }
  const reason = unlisted.find(
    (entry) => entry.server === server || (entry.server === undefined && entry.profile !== undefined),
  );
  if (reason !== undefined) {
    return {
      needs: null,
      sentence: `${chosen}, but its tools could not be listed just now: ${reason.message}${waitSentence(reason.retry_after_seconds)}`,
    };
  }
  if (context.profile !== undefined) return profileRefuses(context.profile);
  return {
    needs: null,
    sentence: `${chosen}, but it lists no tools for this conversation.`,
  };
}

/** How long ago a listing `seconds` old was made, in words. */
function ageOf(seconds: number): string {
  if (seconds < 90) return `${Math.max(0, Math.round(seconds))} seconds ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} minutes ago`;
  return `${Math.round(seconds / 3600)} hours ago`;
}

/** The sentence naming a server's wait, or nothing when it gave none. */
function waitSentence(seconds: number | undefined): string {
  return seconds === undefined ? "" : ` It asked not to be asked again for ${seconds} seconds.`;
}

/** `family` when it names a connection, else undefined (`profile` is a page, not a connection). */
export function connectionNeededFamily(family: unknown): string | undefined {
  return typeof family === "string" && family !== "profile" && CONNECTION_FAMILY.test(family)
    ? family
    : undefined;
}

// ---------------------------------------------------------------------------
// zaru.schedule (AEGIS ADR-139 N17): a schedule proposed to the person as a
// card. The bounds and refusal sentences are N2's, so a proposal the card
// carries is one aegis.schedule.create accepts on timing; the orchestrator
// remains the authority when the person presses Schedule. Its target is one
// of the person's own agents or workflows, read from the orchestrator's
// listing before the card is shown (N18).
// ---------------------------------------------------------------------------

/** What the model is told after a proposal; its turn ends there. */
export const SCHEDULE_PROPOSAL_ANSWER =
  "A Schedule this card was shown to the person; the turn ends here.";

/** N2's bounds (numbers nobody has set; the record carries their reasons). */
const SCHEDULE_MIN_GAP_MINUTES = 5;
const SCHEDULE_JITTER_CAP_SECONDS = 3600;
const SCHEDULE_AT_MIN_AHEAD_MS = 60_000;
const SCHEDULE_AT_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;

const SCHEDULE_REFUSALS = {
  targetKind: "'target_kind' must be agent or workflow.",
  target:
    "'target' must name one of your agents or workflows. Find or make the one that does this, run it once, then propose the schedule naming it.",
  intent: "'intent' must say what the run is for.",
  input: "'input' must be an object.",
  reason: "'reason' must be one sentence for the person.",
  oneTiming:
    "A schedule takes exactly one of 'at' (one run) or 'recurrence' (a repeating run).",
  at: "'at' must be a time at least one minute from now and at most a year ahead.",
  recurrence:
    "'recurrence' must be an object with 'cron', and optionally 'timezone' and 'jitter_seconds'.",
  cron: "'cron' must be five fields: minute, hour, day of month, month and day of week.",
  timezone: "'timezone' must be a time zone name such as Europe/Berlin.",
  gap: `A schedule runs at most once every ${SCHEDULE_MIN_GAP_MINUTES} minutes.`,
  jitter: `'jitter_seconds' must be between 0 and ${SCHEDULE_JITTER_CAP_SECONDS}.`,
} as const;

/** N18's refusals of a target the person's own listing does not hold. */
const SCHEDULE_TARGET_REFUSALS = {
  agent: (target: string) =>
    `You have no agent named '${target}'. Find or make the one that does this, run it once, then propose the schedule naming it.`,
  workflow: (target: string) =>
    `You have no workflow named '${target}'. Find or make the one that does this, run it once, then propose the schedule naming it.`,
  unreadable: "Your agents and workflows could not be read just now, so nothing was proposed.",
} as const;

export interface ScheduleProposal {
  target_kind: "agent" | "workflow";
  target: string;
  intent: string;
  input: Record<string, unknown>;
  at?: string;
  recurrence?: { cron: string; timezone: string; jitter_seconds: number };
  reason: string;
}

export type ScheduleProposalCheck =
  | { ok: true; proposal: ScheduleProposal }
  | { ok: false; error: string };

const RFC3339 =
  /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

const CRON_MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const CRON_DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

/** The values one cron field selects, or null when the field is not valid. */
function cronFieldValues(
  field: string,
  min: number,
  max: number,
  names: readonly string[] = [],
  namesStartAt = min,
): Set<number> | null {
  const value = (token: string): number | null => {
    const named = names.indexOf(token.toUpperCase());
    if (named >= 0) return named + namesStartAt;
    if (!/^\d+$/.test(token)) return null;
    const n = Number(token);
    return n >= min && n <= max ? n : null;
  };
  const values = new Set<number>();
  for (const item of field.split(",")) {
    const [range, stepText, extra] = item.split("/");
    if (extra !== undefined) return null;
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) return null;
      step = Number(stepText);
    }
    let from: number | null;
    let to: number | null;
    if (range === "*") {
      from = min;
      to = max;
    } else if (range.includes("-")) {
      const [a, b, more] = range.split("-");
      if (more !== undefined) return null;
      from = value(a);
      to = value(b);
    } else {
      from = value(range);
      to = stepText === undefined ? from : max;
    }
    if (from === null || to === null || from > to) return null;
    for (let n = from; n <= to; n += step) values.add(n);
  }
  return values;
}

/**
 * The shortest gap, in minutes, between two runs of a five-field cron, or
 * null when the expression is not valid. Within a day the runs are every
 * selected hour at every selected minute; across midnight the gap is from
 * the day's last run to the next day's first, which is the shortest a day
 * boundary can give whatever the day fields select.
 */
function cronShortestGapMinutes(cron: string): number | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = cronFieldValues(fields[0], 0, 59);
  const hours = cronFieldValues(fields[1], 0, 23);
  const days = cronFieldValues(fields[2], 1, 31);
  const months = cronFieldValues(fields[3], 1, 12, CRON_MONTHS, 1);
  const weekdays = cronFieldValues(fields[4], 0, 7, CRON_DAYS, 0);
  if (!minutes || !hours || !days || !months || !weekdays) return null;
  const times = [...hours]
    .flatMap((h) => [...minutes].map((m) => h * 60 + m))
    .sort((a, b) => a - b);
  let gap = 24 * 60 - times[times.length - 1] + times[0];
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, times[i] - times[i - 1]);
  return gap;
}

function isTimeZoneName(name: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(name)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * Checks a `zaru.schedule` proposal's shape against N2's bounds, at `now`,
 * and returns it with N2's defaults filled in (`timezone` UTC,
 * `jitter_seconds` 0), or the first refusal's sentence.
 */
export function validateScheduleProposal(
  args: unknown,
  now: Date,
): ScheduleProposalCheck {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const refuse = (error: string): ScheduleProposalCheck => ({ ok: false, error });
  const isObject = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);

  if (a.target_kind !== "agent" && a.target_kind !== "workflow")
    return refuse(SCHEDULE_REFUSALS.targetKind);
  if (typeof a.target !== "string" || !a.target.trim()) return refuse(SCHEDULE_REFUSALS.target);
  if (typeof a.intent !== "string" || !a.intent.trim()) return refuse(SCHEDULE_REFUSALS.intent);
  // A string input is the run's prompt, carried in the shape
  // `aegis.task.execute` takes for an agent; an object is carried as it is.
  const input: Record<string, unknown> | null =
    typeof a.input === "string" ? { prompt: a.input } : isObject(a.input) ? a.input : null;
  if (input === null) return refuse(SCHEDULE_REFUSALS.input);
  if (typeof a.reason !== "string" || !a.reason.trim()) return refuse(SCHEDULE_REFUSALS.reason);

  const hasAt = a.at !== undefined && a.at !== null;
  const hasRecurrence = a.recurrence !== undefined && a.recurrence !== null;
  if (hasAt === hasRecurrence) return refuse(SCHEDULE_REFUSALS.oneTiming);

  const proposal: ScheduleProposal = {
    target_kind: a.target_kind,
    target: a.target,
    intent: a.intent,
    input,
    reason: a.reason,
  };

  if (hasAt) {
    if (typeof a.at !== "string" || !RFC3339.test(a.at)) return refuse(SCHEDULE_REFUSALS.at);
    const ahead = Date.parse(a.at) - now.getTime();
    if (
      Number.isNaN(ahead) ||
      ahead < SCHEDULE_AT_MIN_AHEAD_MS ||
      ahead > SCHEDULE_AT_MAX_AHEAD_MS
    )
      return refuse(SCHEDULE_REFUSALS.at);
    proposal.at = a.at;
    return { ok: true, proposal };
  }

  if (!isObject(a.recurrence)) return refuse(SCHEDULE_REFUSALS.recurrence);
  const { cron, timezone = "UTC", jitter_seconds = 0 } = a.recurrence;
  if (typeof cron !== "string") return refuse(SCHEDULE_REFUSALS.cron);
  const gap = cronShortestGapMinutes(cron);
  if (gap === null) return refuse(SCHEDULE_REFUSALS.cron);
  if (typeof timezone !== "string" || !isTimeZoneName(timezone))
    return refuse(SCHEDULE_REFUSALS.timezone);
  if (gap < SCHEDULE_MIN_GAP_MINUTES) return refuse(SCHEDULE_REFUSALS.gap);
  if (
    typeof jitter_seconds !== "number" ||
    !Number.isInteger(jitter_seconds) ||
    jitter_seconds < 0 ||
    jitter_seconds > SCHEDULE_JITTER_CAP_SECONDS
  )
    return refuse(SCHEDULE_REFUSALS.jitter);
  proposal.recurrence = { cron, timezone, jitter_seconds };
  return { ok: true, proposal };
}

/** The listing each target kind is read from, and the key its entries are under. */
const SCHEDULE_TARGET_LISTINGS = {
  agent: { tool: "aegis.agent.list", key: "agents" },
  workflow: { tool: "aegis.workflow.list", key: "workflows" },
} as const;

/**
 * The entries of a listing's answer: `{ <key>: [...] }` as the orchestrator
 * answers it, or that object as a tool result's JSON text; null when the
 * answer is a failure or holds no list under the key.
 */
function scheduleTargetEntries(answer: unknown, key: string): unknown[] | null {
  if (!answer || typeof answer !== "object") return null;
  const r = answer as Record<string, unknown>;
  if (r.isError === true) return null;
  if (Array.isArray(r[key])) return r[key] as unknown[];
  const first = Array.isArray(r.content) ? (r.content[0] as Record<string, unknown> | undefined) : undefined;
  if (first?.type !== "text" || typeof first.text !== "string") return null;
  try {
    const parsed = JSON.parse(first.text) as Record<string, unknown> | null;
    return parsed && Array.isArray(parsed[key]) ? (parsed[key] as unknown[]) : null;
  } catch {
    return null;
  }
}

/**
 * AEGIS ADR-139 N18: a proposal whose shape passed names one of the person's
 * own agents or workflows. The listing of its kind is read through `client`
 * under the person's session, and `target` must equal an entry's name or id
 * exactly. Returns null when it does, or the refusal's sentence.
 */
export async function resolveScheduleTarget(
  client: Pick<OrchestratorClient, "invokeTool">,
  user: ZaruUser,
  proposal: Pick<ScheduleProposal, "target_kind" | "target">,
  requestId?: string,
): Promise<string | null> {
  const { tool, key } = SCHEDULE_TARGET_LISTINGS[proposal.target_kind];
  let answer: unknown;
  try {
    answer = await client.invokeTool(user, tool, {}, null, { requestId });
  } catch (error) {
    logError("zaru.schedule.listing_failed", {
      request_id: requestId,
      tool_name: tool,
      error: error instanceof Error ? error : { message: String(error) },
    });
    return SCHEDULE_TARGET_REFUSALS.unreadable;
  }
  const entries = scheduleTargetEntries(answer, key);
  if (entries === null) return SCHEDULE_TARGET_REFUSALS.unreadable;
  const named = entries.some((entry) => {
    if (!entry || typeof entry !== "object") return false;
    const { name, id } = entry as Record<string, unknown>;
    return name === proposal.target || id === proposal.target;
  });
  return named ? null : SCHEDULE_TARGET_REFUSALS[proposal.target_kind](proposal.target);
}

const ZARU_SCHEDULE_TOOL = {
  name: "zaru.schedule",
  description:
    "Propose a schedule to the person: an agent or a workflow of theirs run later, once or again and again. The person sees the proposal with its details filled in and decides whether to make it; this call creates nothing. Use it instead of offering in words to keep an eye on something, check back, follow up or do something again later. Give exactly one of 'at' or 'recurrence'. After calling it, stop: the person chooses.",
  inputSchema: {
    type: "object",
    properties: {
      target_kind: {
        type: "string",
        enum: ["agent", "workflow"],
        description: "Whether the schedule runs an agent or a workflow.",
      },
      target: {
        type: "string",
        description:
          "The name of one of the person's agents or workflows that does this. It must already exist.",
      },
      intent: {
        type: "string",
        description: "What each run is for, in the person's words.",
      },
      input: {
        type: ["object", "string"],
        description:
          "An object of the target's input values, or one string, which is carried as its prompt.",
      },
      at: {
        type: "string",
        description:
          "For one run: the time, in RFC 3339 (for example 2026-10-10T09:00:00Z), at least one minute from now and at most a year ahead.",
      },
      recurrence: {
        type: "object",
        description: `For a repeating run. Runs at most once every ${SCHEDULE_MIN_GAP_MINUTES} minutes.`,
        properties: {
          cron: {
            type: "string",
            description:
              "Five fields: minute, hour, day of month, month and day of week. For example '0 9 * * 1-5' is every weekday at 09:00.",
          },
          timezone: {
            type: "string",
            description: "A time zone name such as Europe/Berlin. Defaults to UTC.",
          },
          jitter_seconds: {
            type: "integer",
            minimum: 0,
            maximum: SCHEDULE_JITTER_CAP_SECONDS,
            description: "Up to this many seconds of random delay for each run. Defaults to 0.",
          },
        },
        required: ["cron"],
      },
      reason: {
        type: "string",
        description:
          "One plain sentence, shown to the person, saying what the schedule will do for them.",
      },
    },
    required: ["target_kind", "target", "intent", "input", "reason"],
  },
};

/**
 * `client` is the orchestrator client the server's tools go through. The
 * Worker's entrypoint passes its own, built with the wait ceiling; the
 * container's Express routes use this module's, which has none. `context`
 * carries what each entrypoint reads from the request's headers.
 */
export function createMcpServerForUser(
  user: ZaruUser,
  capabilities: ReadonlySet<string>,
  requestId?: string,
  client: OrchestratorClient = orchestratorClient,
  requestContext: McpRequestContext = {},
): McpServer {
  // The key's own profile stands for the request's when the request names
  // none and chose no binding (Zaru ADR-0071 D3): the calls, the listing and
  // the mode text all carry it, as they carry a profile the request names.
  const keyProfile =
    requestContext.profile === undefined ? requestProfile(user, requestContext) : undefined;
  const context: McpRequestContext =
    keyProfile !== undefined
      ? { ...requestContext, profile: keyProfile, contexts: undefined }
      : requestContext;
  const reachesNoConnection = keyReachesNoConnection(user, context);
  const mcpServer = new McpServer(
    { ...SERVER_INFO },
    {
      capabilities: {
        tools: {
          listChanged: true,
        },
      },
      instructions: "This MCP endpoint proxies AEGIS tools over SEAL v1.",
    },
  );

  // The chosen profile, read once as the caller when a prompt is built
  // (AEGIS ADR-140 D12); one it cannot read is taught as none.
  let profileRead: Promise<ChosenProfileAnswer | null> | undefined;
  const chosenProfile = async (): Promise<ChosenProfileAnswer | undefined> => {
    if (context.profile === undefined) return undefined;
    profileRead ??= client.getProfile(user, context.profile);
    return (await profileRead) ?? undefined;
  };

  mcpServer.server.setRequestHandler(ListToolsRequestSchema, async () => {
    // The profile rides beside the credential, so the orchestrator computes
    // the set from it; a key with none and no choice keeps no connection
    // family's tool, whatever the orchestrator answers (ADR-0071 D3).
    const answered = await client.listTools(user, { profile: context.profile });
    const listed = reachesNoConnection ? withoutConnectionTools(answered) : answered;
    // The chosen contexts' tools, listed by the orchestrator with the chosen
    // binding. A chosen context that could not be listed, one own server
    // (AEGIS ADR-137 R6) or the whole listing, lists none of its tools and is
    // named in the answer's `_meta` with its reason, never only left out: a
    // list that silently lacks a chosen server's tools reads to the
    // companion as a server that is not connected. A failure is also logged.
    // A chosen profile is listed by its id alone (AEGIS ADR-140 D12).
    let contextTools: Awaited<ReturnType<OrchestratorClient["listContextTools"]>>["tools"] = [];
    let unlisted: UnlistedContext[] = [];
    let stale: StaleContext[] = [];
    const listingChoice =
      context.profile !== undefined
        ? { profile: context.profile }
        : contextChosen(context.contexts)
          ? { contexts: context.contexts! }
          : null;
    if (listingChoice) {
      try {
        ({ tools: contextTools, unlisted, stale } = await client.listContextTools(user, listingChoice));
      } catch (error) {
        logError("context.tools.failed", {
          error: error instanceof Error ? error : { message: String(error) },
        });
        unlisted = unlistedByFailure(listingChoice, error);
      }
      if (unlisted.length > 0) {
        logWarn("context.tools.unlisted", { unlisted });
      }
      if (stale.length > 0) {
        logWarn("context.tools.stale", { stale });
      }
    }
    // The person's set already holds their bound servers' tools (Zaru
    // ADR-0069 D2), so a chosen context's listing may repeat a name: each
    // tool is advertised once, as the person's listing gives it.
    const listedNames = new Set(listed.map((tool) => tool.name));
    const tools = [
      ...listed,
      ...contextTools.filter((tool) => !listedNames.has(tool.name)),
    ];
    // Per-caller mode enum: filter the advertised modes so the schema only
    // exposes options the caller can actually invoke. The same set is
    // mirrored by the dispatch-time gate in `getZaruInit`.
    const modeEnum = allowedModesFor(user, capabilities);
    return {
      tools: [
        ...tools,
        {
          name: "zaru.init",
          description: `Initialize Zaru — an AI agent orchestration assistant powered by the AEGIS platform. Zaru can discover, execute, and coordinate AI agents, build multi-agent workflows, manage credentials and secrets, and operate the full platform. Call this tool when the user wants to activate Zaru, says "zaru init", or asks for Zaru's help with agent orchestration. Returns a system prompt to adopt and the available tools for the requested mode. If no mode is specified, defaults to chat mode.

Available modes:
- chat: Conversation, planning, and Q&A — no tool execution
- agentic: Discover and orchestrate AI agents to perform tasks
- workflow: Design state machines that chain agents with conditional transitions
- execute: Turn natural language intent into running code in one shot
- live: Write and run TypeScript programs in a client-side QuickJS WASM sandbox with AEGIS SDK bindings
- operator: Full platform access including destructive operations and deployment`,
          inputSchema: {
            type: "object",
            properties: {
              mode: {
                type: "string",
                enum: modeEnum,
                description:
                  "Conversation mode. Defaults to chat if not specified.",
              },
              client: {
                type: "object",
                properties: {
                  runtime: { type: "string" },
                  capabilities: {
                    type: "array",
                    items: { type: "string" },
                  },
                },
              },
            },
          },
        },
        {
          name: "zaru.docs",
          description:
            "Search the AEGIS and Zaru documentation. Use this when the user asks how to do something, needs help with a feature, or wants to understand a concept. Returns relevant documentation sections.",
          inputSchema: {
            type: "object",
            properties: {
              query: {
                type: "string",
                description:
                  "Search query — what the user wants to know about. Examples: 'how to create an agent', 'workflow state machine', 'MCP setup', 'pricing plans'",
              },
            },
            required: ["query"],
          },
        },
        ZARU_CONNECTION_NEEDED_TOOL,
        {
          name: "zaru.mode",
          description:
            "Switch Zaru's conversation mode. Returns the updated system prompt and available tools for the new mode. Use this when the user's intent shifts — for example, from chatting about a task to actually executing it with agents.",
          inputSchema: {
            type: "object",
            properties: {
              mode: {
                type: "string",
                enum: modeEnum,
                description: "Target conversation mode",
              },
              reason: {
                type: "string",
                description:
                  "Short explanation of why the mode switch is appropriate",
              },
              client: {
                type: "object",
                description:
                  "Optional client descriptor — runtime and capabilities used for system-prompt augmentation. The chat-uploads gate is driven by the X-Zaru-Capabilities request header, not this field.",
                properties: {
                  runtime: { type: "string" },
                  capabilities: {
                    type: "array",
                    items: { type: "string" },
                  },
                },
              },
            },
            required: ["mode"],
          },
        },
        ZARU_SCHEDULE_TOOL,
        {
          name: "zaru.script.save",
          description:
            "Save a reusable TypeScript script to the user's script library for later use.",
          inputSchema: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description: "Script name for later retrieval",
              },
              description: {
                type: "string",
                description: "Short description of what the script does",
              },
              code: {
                type: "string",
                description: "TypeScript source code to save",
              },
            },
            required: ["name", "description", "code"],
          },
        },
        {
          name: "zaru.script.run",
          description: "Load and execute a previously saved script by name.",
          inputSchema: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description: "Name of the saved script to run",
              },
              input: {
                type: "object",
                description: "Optional input parameters to pass to the script",
              },
            },
            required: ["name"],
          },
        },
        {
          name: "zaru.memory.get",
          description:
            "Fetch the current Zaru User Memory for this user — a single per-user markdown blob describing their preferences, working style, recurring projects, and other signals that make future conversations more useful. Returns { content, version, updated_at }. Always call this before zaru.memory.set so you have the current version for optimistic concurrency.",
          inputSchema: {
            type: "object",
            properties: {},
          },
        },
        {
          name: "zaru.memory.set",
          description:
            "Replace the Zaru User Memory for this user with a new full markdown blob. The `version` argument is MANDATORY and must equal the version returned by the most recent zaru.memory.get — this is optimistic concurrency control. On a version conflict, the tool returns the server's current { content, version, updated_at } so you can re-read, merge your update into the latest content, and retry. Always merge thoughtfully rather than overwriting wholesale; keep memory concise and signal-rich, not a transcript log.",
          inputSchema: {
            type: "object",
            properties: {
              content: {
                type: "string",
                description:
                  "The full new memory document as markdown. This replaces the entire prior content — merge any prior content you want to keep into this string before sending.",
              },
              version: {
                type: "number",
                description:
                  "Version returned by the most recent zaru.memory.get. Required for optimistic concurrency. On mismatch the call returns a structured conflict error with the server's current state.",
              },
            },
            required: ["content", "version"],
          },
        },
        ZARU_CONVERSATIONS_LIST_TOOL,
        ZARU_CONVERSATIONS_READ_TOOL,
        ZARU_CONVERSATIONS_SEARCH_TOOL,
        ZARU_CHAT_TOOL,
        // Zaru ADR-0050 D3 and D4: escalate to every API-key caller; release
        // only while the presented key holds an escalation.
        ...(isApiKey(user.token) ? [ZARU_OPERATOR_ESCALATE_TOOL] : []),
        ...(user.operatorEscalation ? [ZARU_OPERATOR_RELEASE_TOOL] : []),
      ],
      ...(unlisted.length > 0 || stale.length > 0
        ? {
            _meta: {
              ...(unlisted.length > 0 ? { [UNLISTED_META_KEY]: unlisted } : {}),
              ...(stale.length > 0 ? { [STALE_META_KEY]: stale } : {}),
            },
          }
        : {}),
    };
  });

  mcpServer.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    // Handle client-side tools locally — never forward to AEGIS.
    //
    // Note: `zaru.init` and `zaru.mode` historically recorded the client's
    // declared capabilities into per-session server state to drive the
    // ADR-113 chat-uploads gate. That design was wrong on two axes — see
    // `parseCapabilitiesHeader` and the commit message for the full
    // rationale. The capability is a property of the client and is now
    // sourced from the `X-Zaru-Capabilities` HTTP header on every request.
    // The `client.capabilities` array on these tools remains in use by
    // `getZaruInit()` for system-prompt augmentation per ADR-110.
    if (name === "zaru.init") {
      const mode = (args as Record<string, unknown>)?.mode as
        | string
        | undefined;
      const client = (args as Record<string, unknown>)?.client as
        | { runtime?: string; capabilities?: unknown }
        | undefined;
      const merged = resolveCapabilities(capabilities, client?.capabilities);
      const result = getZaruInit(
        mode,
        merged,
        client?.runtime,
        user,
        context.contexts ?? {},
        await chosenProfile(),
        reachesNoConnection,
      );
      if (!result) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "Unknown mode" }) },
          ],
          isError: true,
        };
      }
      const withMemory = await injectMemoryIntoInit(zaruClient, user, result);
      return normalizeToolResult(withMemory);
    }

    if (name === "zaru.docs") {
      const query = (args as Record<string, unknown>)?.query as string;
      if (!query) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "Query is required" }),
            },
          ],
          isError: true,
        };
      }
      try {
        const result = await searchDocs(query);
        return normalizeToolResult(result);
      } catch (err) {
        logError("zaru.docs.failed", {
          error: err instanceof Error ? err : { message: String(err) },
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "Failed to search docs" }),
            },
          ],
          isError: true,
        };
      }
    }

    if (name === ZARU_CONNECTION_NEEDED_TOOL.name) {
      const family = connectionNeededFamily(
        (args as Record<string, unknown> | undefined)?.family,
      );
      if (family === undefined) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: CONNECTION_FAMILY_REFUSAL }) },
          ],
          isError: true,
        };
      }
      try {
        const answer = await connectionNeeded(user, family, client, context);
        return { content: [{ type: "text", text: JSON.stringify(answer) }] };
      } catch (err) {
        logError("zaru.connection.needed.failed", {
          error: err instanceof Error ? err : { message: String(err) },
        });
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: CONNECTION_READ_FAILED }) },
          ],
          isError: true,
        };
      }
    }

    if (name === "zaru.mode") {
      const targetMode = (args as Record<string, unknown>)?.mode as string;
      const reason = (args as Record<string, unknown>)?.reason as
        | string
        | undefined;
      const client = (args as Record<string, unknown>)?.client as
        | { runtime?: string; capabilities?: unknown }
        | undefined;
      const merged = resolveCapabilities(capabilities, client?.capabilities);
      const result = getZaruInit(
        targetMode,
        merged,
        client?.runtime,
        user,
        context.contexts ?? {},
        await chosenProfile(),
        reachesNoConnection,
      );
      if (!result) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "Unknown mode" }) },
          ],
          isError: true,
        };
      }
      const withMemory = await injectMemoryIntoInit(zaruClient, user, result);
      return normalizeToolResult({
        ...withMemory,
        reason,
        action: "mode_switch_requested",
      });
    }

    // AEGIS ADR-139 N17: a proposal, never a schedule. Nothing is created or
    // recorded here; Zaru Web renders the structured content as the
    // "Schedule this" card, and the person's press makes the schedule through
    // aegis.schedule.create. The answer tells the model its turn ends, as a
    // mode switch's does (Zaru ADR-0028 W42). Its shape is checked first, and
    // only then its target against the person's own listing (N18).
    if (name === "zaru.schedule") {
      const checked = validateScheduleProposal(args, new Date());
      const refusal = checked.ok
        ? await resolveScheduleTarget(client, user, checked.proposal, requestId)
        : checked.error;
      if (!checked.ok || refusal !== null) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: refusal }) },
          ],
          isError: true,
        };
      }
      return {
        content: [{ type: "text", text: SCHEDULE_PROPOSAL_ANSWER }],
        structuredContent: { action: "schedule_proposed", ...checked.proposal },
        isError: false,
      };
    }

    if (name === "zaru.execute_typescript") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error:
                "execute_typescript is a client-side tool and must be handled by the client, not the MCP server.",
            }),
          },
        ],
        isError: true,
      };
    }

    if (name === "zaru.script.save" || name === "zaru.script.run") {
      return handleZaruScriptTool(
        client,
        user,
        name,
        args,
        requestId,
        context.conversationId,
        context.profile,
      );
    }

    if (name === "zaru.memory.get") {
      return handleZaruMemoryGet(zaruClient, user);
    }

    if (name === "zaru.memory.set") {
      return handleZaruMemorySet(zaruClient, user, args);
    }

    if (name === ZARU_CONVERSATIONS_LIST_TOOL.name) {
      return handleZaruConversationsList(
        zaruClient,
        user,
        args,
        context.conversationId,
      );
    }

    if (name === ZARU_CONVERSATIONS_READ_TOOL.name) {
      return handleZaruConversationsRead(
        zaruClient,
        user,
        args,
        context.conversationId,
      );
    }

    if (name === ZARU_CONVERSATIONS_SEARCH_TOOL.name) {
      return handleZaruConversationsSearch(
        zaruClient,
        user,
        args,
        context.conversationId,
      );
    }

    if (name === ZARU_CHAT_TOOL.name) {
      return handleZaruChat(zaruClient, user, args, context.zaruTurn === true);
    }

    if (name === "zaru.operator.escalate") {
      return handleOperatorEscalate(client, user, args);
    }

    if (name === "zaru.operator.release") {
      return handleOperatorRelease(client, user);
    }

    // ADR-113 defence-in-depth: reject `attachments` from any client that has
    // not declared the "chat-uploads" capability via the X-Zaru-Capabilities
    // request header. The orchestrator and the Zaru web client also gate
    // this — the MCP server must not silently forward attachments from a
    // non-capable client.
    if (shouldRejectAttachments(name, args, capabilities)) {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error:
                "attachments are only accepted from clients that declare the 'chat-uploads' capability via the X-Zaru-Capabilities request header.",
            }),
          },
        ],
        isError: true,
      };
    }

    // The listing drops every connection tool when the key reaches none
    // (`withoutConnectionTools`). The call refuses on that same test, before
    // a session is used, so nothing is asked of the connection.
    if (reachesNoConnection && connectionBackedTool(name)) {
      return failureToolResult({
        kind: "refused",
        policy: true,
        code: "CREDENTIAL_BINDING_REQUIRED",
        message: KEY_REACHES_NONE,
        needs: { family: "profile", page: "/vault/profiles" },
      });
    }

    try {
      const result = await client.invokeTool(
        user,
        name,
        (args as Record<string, unknown>) ?? {},
        null,
        {
          requestId,
          contexts: context.contexts,
          conversationId: context.conversationId,
          profile: context.profile,
        },
      );
      return normalizeToolResult(result);
    } catch (error) {
      logError("tool.dispatch.failed", {
        tool_name: name,
        error: error instanceof Error ? error : { message: String(error) },
      });
      throw error;
    }
  });

  return mcpServer;
}

/**
 * POST /mcp/v1 - Handle StreamableHTTP requests.
 *
 * Stateless mode: every HTTP request gets a fresh transport and `McpServer`.
 * The server holds no per-session state — restart-survival is therefore
 * trivial. Client capability declarations (ADR-113 chat-uploads gate) are
 * read from the `X-Zaru-Capabilities` request header on every call, NOT
 * stored server-side. See `parseCapabilitiesHeader`.
 */
export async function handleStreamableHttp(
  req: ZaruRequest,
  res: Response,
): Promise<void> {
  const user = req.zaruUser;
  if (!user) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const capabilities = parseCapabilitiesHeader(
    req.headers["x-zaru-capabilities"],
  );
  const chosen = parseContextsHeader(req.headers[ZARU_CONTEXTS_HEADER]);
  if ("error" in chosen) {
    res.status(400).json({ error: chosen.error });
    return;
  }
  const conversation = parseConversationHeader(
    req.headers[ZARU_CONVERSATION_HEADER],
  );
  if ("error" in conversation) {
    res.status(400).json({ error: conversation.error });
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  const server = createMcpServerForUser(
    user,
    capabilities,
    req.requestId,
    orchestratorClient,
    {
      zaruTurn: carriesZaruTurn(req.headers[ZARU_TURN_HEADER]),
      contexts: chosen.contexts,
      profile: chosen.profile,
      conversationId: conversation.conversationId,
    },
  );
  await server.connect(transport);

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  await transport.handleRequest(req, res, req.body);
}

/**
 * GET /mcp/v1 - Server-initiated notifications via SSE (per StreamableHTTP spec).
 *
 * Stateless mode does not support server-initiated push, so return 405.
 */
export async function handleStreamableHttpGet(
  _req: ZaruRequest,
  res: Response,
): Promise<void> {
  res
    .status(405)
    .json({ error: "Method Not Allowed: server-initiated push not supported" });
}

/**
 * DELETE /mcp/v1 - Session cleanup.
 *
 * Stateless mode holds no session state, so DELETE is a no-op.
 */
export async function handleStreamableHttpDelete(
  _req: ZaruRequest,
  res: Response,
): Promise<void> {
  res.status(200).json({ status: "ok" });
}
