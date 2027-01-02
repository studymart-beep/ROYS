import { randomUUID } from "node:crypto";
import {
  createSupabaseDatabase,
  type RoysDatabase,
} from "../../src/db/client.js";

/**
 * In-memory fake of the PostgREST endpoints used by ROYS.
 *
 * The Supabase client is real (including URL building, headers, response
 * processing and `.retry(false)` behaviour); only the HTTP transport is
 * replaced. The fake mirrors the parts of the Phase 4 SQL schema that matter
 * for tests: unique keys, upserts with merge/ignore semantics, sequence
 * ordering, owner checks, the `remember_memory` / `archive_memory` RPCs and
 * idempotent memory events.
 */

const MEMORY_KINDS = new Set([
  "instruction",
  "preference",
  "business_info",
  "decision",
  "strategy",
  "lead",
  "outreach_draft",
  "outreach_outcome",
  "research_finding",
]);

export interface ConversationRow {
  [key: string]: unknown;
  id: string;
  owner_id: string;
  channel: string;
  external_chat_id: string;
  created_at: string;
  updated_at: string;
}

export interface ConversationMessageRow {
  [key: string]: unknown;
  id: string;
  conversation_id: string;
  owner_id: string;
  sequence: number;
  role: "user" | "model";
  content: string;
  telegram_update_id: number | null;
  telegram_message_id: number | null;
  created_at: string;
}

export interface UserMemoryRow {
  [key: string]: unknown;
  id: string;
  owner_id: string;
  kind: string;
  title: string | null;
  content: string;
  status: string | null;
  metadata: Record<string, unknown>;
  dedupe_key: string | null;
  is_active: boolean;
  archived_at: string | null;
  source_conversation_id: string | null;
  source_update_id: number | null;
  source_telegram_message_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryEventRow {
  [key: string]: unknown;
  id: string;
  owner_id: string;
  memory_id: string;
  event_type: string;
  idempotency_key: string;
  payload: Record<string, unknown>;
  source_conversation_id: string | null;
  source_update_id: number | null;
  created_at: string;
}

export interface ModelHealthRow {
  [key: string]: unknown;
  model_id: string;
  display_name: string | null;
  description: string | null;
  first_discovered_at: string;
  last_discovered_at: string;
  last_checked_at: string | null;
  last_verified_at: string | null;
  free_tier_eligibility: "eligible" | "ineligible" | "unverified";
  eligibility_reason: string | null;
  capabilities: Record<string, unknown>;
  status: string;
  in_pool: boolean;
  last_error: Record<string, unknown> | null;
  cooldown_until: string | null;
  consecutive_failures: number;
  success_count: number;
  failure_count: number;
  latency_ms: number | null;
  quota: Record<string, unknown>;
  last_used_at: string | null;
}

export interface FakeDatabaseState {
  conversations: ConversationRow[];
  conversationMessages: ConversationMessageRow[];
  userMemories: UserMemoryRow[];
  memoryEvents: MemoryEventRow[];
  geminiModelHealth: ModelHealthRow[];
  nextSequence: number;
  nowMs: number;
}

export interface FakeRequestLog {
  method: string;
  path: string;
  table: string | null;
  rpc: string | null;
  url: string;
  headers: Headers;
  body: unknown;
}

export interface FakeFailureSpec {
  /** How many matching requests fail. Default 1; use Infinity for persistent. */
  times?: number;
  method?: string;
  table?: string;
  rpc?: string;
  /** HTTP status for the injected error (default 503). */
  status?: number;
  /** Extra/overriding PostgREST error body fields (message, code, ...). */
  errorBody?: Record<string, unknown>;
  /** Throw from fetch instead of returning an HTTP response. */
  throwError?: Error;
  /** Return a successful response with this body (for schema-shape tests). */
  successBody?: unknown;
}

interface ActiveFailure {
  spec: FakeFailureSpec;
  remaining: number;
}

export interface FakePostgrest {
  fetch: typeof fetch;
  state: FakeDatabaseState;
  requests: FakeRequestLog[];
  failNext(spec: FakeFailureSpec): void;
  clearFailures(): void;
}

export interface FakeSupabase extends FakePostgrest {
  db: RoysDatabase;
}

class FakeRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function errorResponse(
  status: number,
  body: Record<string, unknown>,
): Response {
  return jsonResponse(
    {
      code: null,
      details: null,
      hint: null,
      message: "injected database failure",
      ...body,
    },
    status,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new FakeRequestError(400, "22P02", "expected a JSON object");
  }
  return value;
}

function asString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FakeRequestError(400, "22023", `invalid ${name}`);
  }
  return value;
}

function asNullableString(value: unknown, name: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new FakeRequestError(400, "22P02", `invalid ${name}`);
  }
  return value;
}

function asNullableNonNegativeInteger(
  value: unknown,
  name: string,
): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new FakeRequestError(400, "22P02", `invalid ${name}`);
  }
  return value;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Convert a PostgreSQL ILIKE pattern (backslash escapes) to a RegExp. */
function likeToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "\\") {
      const next = pattern[index + 1];
      if (next === undefined) {
        source += "\\\\";
      } else {
        source += escapeRegExp(next);
        index += 1;
      }
    } else if (char === "%") {
      source += "[\\s\\S]*";
    } else if (char === "_") {
      source += "[\\s\\S]";
    } else {
      source += escapeRegExp(char);
    }
  }
  return new RegExp(`${source}$`, "i");
}

interface Filter {
  column: string;
  op: string;
  value: string;
}

const STRUCTURAL_PARAMS = new Set([
  "select",
  "on_conflict",
  "columns",
  "order",
  "limit",
  "offset",
]);

function parseFilters(searchParams: URLSearchParams): Filter[] {
  const filters: Filter[] = [];
  for (const [column, raw] of searchParams.entries()) {
    if (STRUCTURAL_PARAMS.has(column)) continue;
    const separator = raw.indexOf(".");
    if (separator === -1) {
      throw new FakeRequestError(400, "PGRST100", `invalid filter ${column}`);
    }
    filters.push({
      column,
      op: raw.slice(0, separator),
      value: raw.slice(separator + 1),
    });
  }
  return filters;
}

function equalsFilterValue(actual: unknown, expected: string): boolean {
  if (actual === null || actual === undefined) return expected === "null";
  if (typeof actual === "boolean" || typeof actual === "number") {
    return String(actual) === expected;
  }
  return String(actual) === expected;
}

function matchesFilters(
  row: Record<string, unknown>,
  filters: Filter[],
): boolean {
  for (const filter of filters) {
    const actual = row[filter.column];
    switch (filter.op) {
      case "eq":
        if (!equalsFilterValue(actual, filter.value)) return false;
        break;
      case "neq":
        if (equalsFilterValue(actual, filter.value)) return false;
        break;
      case "ilike":
        if (
          typeof actual !== "string" ||
          !likeToRegExp(filter.value).test(actual)
        ) {
          return false;
        }
        break;
      default:
        throw new FakeRequestError(
          400,
          "PGRST100",
          `unsupported filter operator ${filter.op}`,
        );
    }
  }
  return true;
}

interface OrderSpec {
  column: string;
  ascending: boolean;
  nullsFirst: boolean;
}

function parseOrder(order: string | null): OrderSpec[] {
  if (!order) return [];
  return order.split(",").map((part) => {
    const [column, direction, nulls] = part.split(".");
    if (!column) {
      throw new FakeRequestError(400, "PGRST100", "invalid order");
    }
    const ascending = direction !== "desc";
    const nullsFirst =
      nulls === "nullsfirst"
        ? true
        : nulls === "nullslast"
          ? false
          : !ascending;
    return { column, ascending, nullsFirst };
  });
}

function compareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  const leftString = String(left);
  const rightString = String(right);
  if (leftString === rightString) return 0;
  return leftString < rightString ? -1 : 1;
}

function sortRows(
  rows: Record<string, unknown>[],
  orders: OrderSpec[],
): Record<string, unknown>[] {
  if (orders.length === 0) return [...rows];
  return [...rows].sort((left, right) => {
    for (const order of orders) {
      const leftValue = left[order.column];
      const rightValue = right[order.column];
      const leftNull = leftValue === null || leftValue === undefined;
      const rightNull = rightValue === null || rightValue === undefined;
      if (leftNull || rightNull) {
        if (leftNull && rightNull) continue;
        const nullComparison = leftNull ? -1 : 1;
        return order.nullsFirst ? nullComparison : -nullComparison;
      }
      const comparison = compareValues(leftValue, rightValue);
      if (comparison !== 0) return order.ascending ? comparison : -comparison;
    }
    return 0;
  });
}

function projectRow(
  row: Record<string, unknown>,
  select: string | null,
): Record<string, unknown> {
  if (!select || select === "*") return { ...row };
  const columns = select
    .split(",")
    .map((column) => column.trim())
    .filter((column) => column.length > 0);
  const projected: Record<string, unknown> = {};
  for (const column of columns) {
    projected[column] = row[column] ?? null;
  }
  return projected;
}

function rowsForTable(
  state: FakeDatabaseState,
  table: string,
): Record<string, unknown>[] | null {
  switch (table) {
    case "conversations":
      return state.conversations;
    case "conversation_messages":
      return state.conversationMessages;
    case "user_memories":
      return state.userMemories;
    case "memory_events":
      return state.memoryEvents;
    case "gemini_model_health":
      return state.geminiModelHealth;
    default:
      return null;
  }
}

function nextTimestamp(state: FakeDatabaseState): string {
  state.nowMs += 1000;
  return new Date(state.nowMs).toISOString();
}

function parseSelected(searchParams: URLSearchParams): string | null {
  return searchParams.get("select");
}

function handleGet(
  state: FakeDatabaseState,
  table: string,
  searchParams: URLSearchParams,
): Response {
  const rows = rowsForTable(state, table);
  if (!rows) {
    return errorResponse(404, {
      code: "PGRST205",
      message: "table not found",
    });
  }
  const filters = parseFilters(searchParams);
  let result = rows.filter((row) => matchesFilters(row, filters));
  result = sortRows(result, parseOrder(searchParams.get("order")));
  const limitParam = searchParams.get("limit");
  if (limitParam !== null) {
    const limit = Number.parseInt(limitParam, 10);
    if (!Number.isInteger(limit) || limit < 0) {
      throw new FakeRequestError(400, "PGRST100", "invalid limit");
    }
    result = result.slice(0, limit);
  }
  const select = parseSelected(searchParams);
  return jsonResponse(result.map((row) => projectRow(row, select)));
}

function handleConversationsUpsert(
  state: FakeDatabaseState,
  payloads: Record<string, unknown>[],
  select: string | null,
): Response {
  const affected: Record<string, unknown>[] = [];
  for (const payload of payloads) {
    const ownerId = asString(payload.owner_id, "owner_id");
    const channel =
      typeof payload.channel === "string" && payload.channel.length > 0
        ? payload.channel
        : "telegram";
    const externalChatId = asString(
      payload.external_chat_id,
      "external_chat_id",
    );

    const existing = state.conversations.find(
      (row) =>
        row.owner_id === ownerId &&
        row.channel === channel &&
        row.external_chat_id === externalChatId,
    );
    if (existing) {
      existing.updated_at = nextTimestamp(state);
      affected.push(existing);
      continue;
    }

    const timestamp = nextTimestamp(state);
    const row: ConversationRow = {
      id: randomUUID(),
      owner_id: ownerId,
      channel,
      external_chat_id: externalChatId,
      created_at: timestamp,
      updated_at: timestamp,
    };
    state.conversations.push(row);
    affected.push(row);
  }

  if (!select) return new Response(null, { status: 201 });
  return jsonResponse(
    affected.map((row) => projectRow(row, select)),
    201,
  );
}

function handleConversationMessagesUpsert(
  state: FakeDatabaseState,
  payloads: Record<string, unknown>[],
  searchParams: URLSearchParams,
  headers: Headers,
): Response {
  const prefer = headers.get("Prefer") ?? "";
  const ignoreDuplicates = /resolution=ignore-duplicates/.test(prefer);
  const mergeDuplicates = /resolution=merge-duplicates/.test(prefer);
  const select = parseSelected(searchParams);
  const affected: Record<string, unknown>[] = [];

  for (const payload of payloads) {
    const conversationId = asString(payload.conversation_id, "conversation_id");
    const ownerId = asString(payload.owner_id, "owner_id");
    const role = payload.role;
    if (role !== "user" && role !== "model") {
      throw new FakeRequestError(400, "23514", "invalid role");
    }
    const content = payload.content;
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new FakeRequestError(400, "23514", "invalid content");
    }
    const updateId = asNullableNonNegativeInteger(
      payload.telegram_update_id,
      "telegram_update_id",
    );
    const messageId = asNullableNonNegativeInteger(
      payload.telegram_message_id,
      "telegram_message_id",
    );

    const conversation = state.conversations.find(
      (row) => row.id === conversationId,
    );
    if (!conversation || conversation.owner_id !== ownerId) {
      throw new FakeRequestError(409, "23503", "foreign key violation");
    }

    // PostgreSQL unique constraints treat NULLs as distinct, so conflict
    // detection only applies when the update id is present.
    const existing =
      updateId === null
        ? undefined
        : state.conversationMessages.find(
            (row) =>
              row.conversation_id === conversationId &&
              row.telegram_update_id === updateId &&
              row.role === role,
          );

    if (existing) {
      if (ignoreDuplicates) continue;
      if (mergeDuplicates) {
        existing.content = content;
        existing.telegram_message_id = messageId;
        affected.push(existing);
        continue;
      }
      throw new FakeRequestError(409, "23505", "duplicate message");
    }

    const row: ConversationMessageRow = {
      id: randomUUID(),
      conversation_id: conversationId,
      owner_id: ownerId,
      sequence: state.nextSequence,
      role,
      content,
      telegram_update_id: updateId,
      telegram_message_id: messageId,
      created_at: nextTimestamp(state),
    };
    state.nextSequence += 1;
    state.conversationMessages.push(row);
    affected.push(row);
  }

  // `.upsert(...).select(...)` returns representation; a plain upsert does not.
  const wantsRepresentation = select !== null;
  if (!wantsRepresentation) return new Response(null, { status: 201 });
  return jsonResponse(
    affected.map((row) => projectRow(row, select)),
    201,
  );
}

function handlePost(
  state: FakeDatabaseState,
  table: string,
  searchParams: URLSearchParams,
  headers: Headers,
  body: unknown,
): Response {
  const payloads = (Array.isArray(body) ? body : [body]).map(asRecord);
  switch (table) {
    case "conversations":
      return handleConversationsUpsert(
        state,
        payloads,
        parseSelected(searchParams),
      );
    case "conversation_messages":
      return handleConversationMessagesUpsert(
        state,
        payloads,
        searchParams,
        headers,
      );
    case "gemini_model_health":
      return handleModelHealthUpsert(state, payloads);
    default:
      return errorResponse(404, {
        code: "PGRST205",
        message: "table not found",
      });
  }
}

function handleModelHealthUpsert(
  state: FakeDatabaseState,
  payloads: Record<string, unknown>[],
): Response {
  for (const payload of payloads) {
    const modelId = asString(payload.model_id, "model_id");
    const row = payload as ModelHealthRow;
    const existingIndex = state.geminiModelHealth.findIndex(
      (item) => item.model_id === modelId,
    );
    if (existingIndex === -1) {
      state.geminiModelHealth.push(row);
    } else {
      state.geminiModelHealth[existingIndex] = row;
    }
  }
  return new Response(null, { status: 201 });
}

function handleDelete(
  state: FakeDatabaseState,
  table: string,
  searchParams: URLSearchParams,
): Response {
  const rows = rowsForTable(state, table);
  if (!rows) {
    return errorResponse(404, {
      code: "PGRST205",
      message: "table not found",
    });
  }
  const filters = parseFilters(searchParams);
  const removed = rows.filter((row) => matchesFilters(row, filters));
  const remaining = rows.filter((row) => !matchesFilters(row, filters));
  if (table === "conversations") {
    const removedIds = new Set(removed.map((row) => String(row.id)));
    state.conversationMessages = state.conversationMessages.filter(
      (row) => !removedIds.has(row.conversation_id),
    );
  }
  switch (table) {
    case "conversations":
      state.conversations = remaining as ConversationRow[];
      break;
    case "conversation_messages":
      state.conversationMessages = remaining as ConversationMessageRow[];
      break;
    case "user_memories":
      state.userMemories = remaining as UserMemoryRow[];
      break;
    case "memory_events":
      state.memoryEvents = remaining as MemoryEventRow[];
      break;
    case "gemini_model_health":
      state.geminiModelHealth = remaining as ModelHealthRow[];
      break;
  }
  return new Response(null, { status: 204 });
}

function findMemoryBySource(
  state: FakeDatabaseState,
  conversationId: string | null,
  ownerId: string,
): ConversationRow | undefined {
  if (conversationId === null) return undefined;
  return state.conversations.find(
    (row) => row.id === conversationId && row.owner_id === ownerId,
  );
}

function insertMemoryEvent(
  state: FakeDatabaseState,
  event: {
    owner_id: string;
    memory_id: string;
    event_type: string;
    idempotency_key: string;
    payload: Record<string, unknown>;
    source_conversation_id: string | null;
    source_update_id: number | null;
    created_at: string;
  },
): void {
  const duplicate = state.memoryEvents.some(
    (row) =>
      row.owner_id === event.owner_id &&
      row.idempotency_key === event.idempotency_key,
  );
  if (duplicate) return;
  state.memoryEvents.push({
    id: randomUUID(),
    ...event,
  });
}

function handleRememberMemory(
  state: FakeDatabaseState,
  body: unknown,
): Response {
  const params = asRecord(body);
  const memoryId = asString(params.p_memory_id, "p_memory_id");
  const ownerId = asString(params.p_owner_id, "p_owner_id");
  const kind = asString(params.p_kind, "p_kind");
  if (!MEMORY_KINDS.has(kind)) {
    throw new FakeRequestError(400, "23514", "invalid kind");
  }
  const content = asString(params.p_content, "p_content");
  const title = asNullableString(params.p_title, "p_title");
  const status = asNullableString(params.p_status, "p_status");
  const metadata = isRecord(params.p_metadata) ? params.p_metadata : {};
  const dedupeKey = asNullableString(params.p_dedupe_key, "p_dedupe_key");
  const sourceConversationId = asNullableString(
    params.p_source_conversation_id,
    "p_source_conversation_id",
  );
  const sourceUpdateId = asNullableNonNegativeInteger(
    params.p_source_update_id,
    "p_source_update_id",
  );
  const sourceMessageId = asNullableNonNegativeInteger(
    params.p_source_telegram_message_id,
    "p_source_telegram_message_id",
  );
  const eventKey = asString(
    params.p_event_idempotency_key,
    "p_event_idempotency_key",
  );

  if (sourceConversationId !== null) {
    const sourceConversation = findMemoryBySource(
      state,
      sourceConversationId,
      ownerId,
    );
    if (!sourceConversation) {
      throw new FakeRequestError(409, "23503", "foreign key violation");
    }
  }

  let memory: UserMemoryRow | undefined;
  if (dedupeKey !== null) {
    memory = state.userMemories.find(
      (row) => row.owner_id === ownerId && row.dedupe_key === dedupeKey,
    );
  } else {
    memory = state.userMemories.find((row) => row.id === memoryId);
  }

  if (memory) {
    if (memory.owner_id !== ownerId) {
      // Mirrors the RPC's `where user_memories.owner_id = excluded.owner_id`.
      throw new FakeRequestError(
        400,
        "P0001",
        "memory record could not be stored",
      );
    }
    const timestamp = nextTimestamp(state);
    memory.kind = kind;
    memory.title = title;
    memory.content = content;
    memory.status = status;
    memory.metadata = { ...metadata };
    memory.is_active = true;
    memory.archived_at = null;
    memory.source_conversation_id = sourceConversationId;
    memory.source_update_id = sourceUpdateId;
    memory.source_telegram_message_id = sourceMessageId;
    memory.updated_at = timestamp;
  } else {
    if (state.userMemories.some((row) => row.id === memoryId)) {
      throw new FakeRequestError(409, "23505", "duplicate memory id");
    }
    const timestamp = nextTimestamp(state);
    memory = {
      id: memoryId,
      owner_id: ownerId,
      kind,
      title,
      content,
      status,
      metadata: { ...metadata },
      dedupe_key: dedupeKey,
      is_active: true,
      archived_at: null,
      source_conversation_id: sourceConversationId,
      source_update_id: sourceUpdateId,
      source_telegram_message_id: sourceMessageId,
      created_at: timestamp,
      updated_at: timestamp,
    };
    state.userMemories.push(memory);
  }

  insertMemoryEvent(state, {
    owner_id: ownerId,
    memory_id: memory.id,
    event_type: "remembered",
    idempotency_key: eventKey,
    payload: { kind: memory.kind, dedupe_key: memory.dedupe_key },
    source_conversation_id: sourceConversationId,
    source_update_id: sourceUpdateId,
    created_at: nextTimestamp(state),
  });

  return jsonResponse({ ...memory });
}

function handleArchiveMemory(
  state: FakeDatabaseState,
  body: unknown,
): Response {
  const params = asRecord(body);
  const ownerId = asString(params.p_owner_id, "p_owner_id");
  const memoryId = asString(params.p_memory_id, "p_memory_id");
  const eventKey = asString(
    params.p_event_idempotency_key,
    "p_event_idempotency_key",
  );

  const memory = state.userMemories.find(
    (row) => row.id === memoryId && row.owner_id === ownerId,
  );
  if (!memory) return jsonResponse(null);

  const timestamp = nextTimestamp(state);
  memory.is_active = false;
  memory.archived_at = memory.archived_at ?? timestamp;
  memory.updated_at = timestamp;

  insertMemoryEvent(state, {
    owner_id: ownerId,
    memory_id: memory.id,
    event_type: "archived",
    idempotency_key: eventKey,
    payload: { kind: memory.kind },
    source_conversation_id: memory.source_conversation_id,
    source_update_id: memory.source_update_id,
    created_at: timestamp,
  });

  return jsonResponse({ ...memory });
}

function handleRpc(
  state: FakeDatabaseState,
  rpc: string,
  body: unknown,
): Response {
  switch (rpc) {
    case "remember_memory":
      return handleRememberMemory(state, body);
    case "archive_memory":
      return handleArchiveMemory(state, body);
    default:
      return errorResponse(404, {
        code: "PGRST202",
        message: "function not found",
      });
  }
}

function matchesFailure(
  spec: FakeFailureSpec,
  method: string,
  table: string | null,
  rpc: string | null,
): boolean {
  if (spec.method && spec.method.toUpperCase() !== method) return false;
  if (spec.table && spec.table !== table) return false;
  if (spec.rpc && spec.rpc !== rpc) return false;
  return true;
}

export function createFakePostgrest(): FakePostgrest {
  const state: FakeDatabaseState = {
    conversations: [],
    conversationMessages: [],
    userMemories: [],
    memoryEvents: [],
    geminiModelHealth: [],
    nextSequence: 1,
    nowMs: Date.parse("2027-01-01T00:00:00.000Z"),
  };
  const requests: FakeRequestLog[] = [];
  const failures: ActiveFailure[] = [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const urlString =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const url = new URL(urlString);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);

    let body: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      body = JSON.parse(init.body) as unknown;
    }

    let table: string | null = null;
    let rpc: string | null = null;
    const path = url.pathname;
    if (path.startsWith("/rest/v1/rpc/")) {
      rpc = decodeURIComponent(path.slice("/rest/v1/rpc/".length));
    } else if (path.startsWith("/rest/v1/")) {
      table = decodeURIComponent(path.slice("/rest/v1/".length));
    }

    requests.push({
      method,
      path,
      table,
      rpc,
      url: urlString,
      headers,
      body,
    });

    for (const active of failures) {
      if (active.remaining <= 0) continue;
      if (!matchesFailure(active.spec, method, table, rpc)) continue;
      active.remaining -= 1;
      if (active.spec.throwError) throw active.spec.throwError;
      if (active.spec.successBody !== undefined) {
        return jsonResponse(active.spec.successBody, active.spec.status ?? 200);
      }
      return errorResponse(
        active.spec.status ?? 503,
        active.spec.errorBody ?? {},
      );
    }

    try {
      if (rpc !== null) {
        if (method !== "POST") {
          return errorResponse(405, {
            code: "PGRST102",
            message: "method not allowed",
          });
        }
        return handleRpc(state, rpc, body);
      }

      if (table !== null) {
        if (method === "GET") {
          return handleGet(state, table, url.searchParams);
        }
        if (method === "POST") {
          return handlePost(state, table, url.searchParams, headers, body);
        }
        if (method === "DELETE") {
          return handleDelete(state, table, url.searchParams);
        }
      }

      return errorResponse(404, {
        code: "PGRST205",
        message: "endpoint not found",
      });
    } catch (error) {
      if (error instanceof FakeRequestError) {
        return errorResponse(error.status, {
          code: error.code,
          message: error.message,
        });
      }
      throw error;
    }
  };

  return {
    fetch: fakeFetch,
    state,
    requests,
    failNext(spec) {
      failures.push({
        spec,
        remaining: spec.times ?? 1,
      });
    },
    clearFailures() {
      failures.length = 0;
    },
  };
}

/** Real Supabase client wired to the in-memory PostgREST fake. */
export function createFakeSupabase(): FakeSupabase {
  const fake = createFakePostgrest();
  const db = createSupabaseDatabase({
    url: "https://fake-project.supabase.co",
    // Synthetic, structurally valid secret key. Not a real credential.
    serviceRoleKey: `sb_secret_${"synthetic".repeat(3)}`,
    fetchImpl: fake.fetch,
  });
  return {
    db,
    fetch: fake.fetch,
    state: fake.state,
    requests: fake.requests,
    failNext: fake.failNext,
    clearFailures: fake.clearFailures,
  };
}
