import { randomUUID } from "node:crypto";
import { type Db, nowIso } from "../core/db.js";
import type { ElicitationField, ElicitationRequestView, PublicElicitation } from "../http/ui/types.js";
import { type JsonObject, isRecord, isStringArray, parseJsonObject, recordOrEmpty, stringField } from "../util/json.js";
import { McpConfigError } from "./protocol.js";

/** Questions an MCP server asks in the middle of a call. They wait here until the operator answers. */

export function createElicitation(
  db: Db,
  input: {
    serverId: string;
    inboxId: string;
    sessionKey: string;
    method: string;
    params: JsonObject;
    manual: JsonObject;
    auto: JsonObject;
    requestState?: string;
  },
): string {
  const id = randomUUID();
  db.query(
    `INSERT INTO mcp_elicitations
      (id, server_id, inbox_id, session_key, method, params_json, manual_json, auto_json, request_state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.serverId,
    input.inboxId,
    input.sessionKey,
    input.method,
    JSON.stringify(input.params),
    JSON.stringify(input.manual),
    JSON.stringify(input.auto),
    input.requestState ?? null,
  );
  return id;
}

export function listPendingElicitations(db: Db): PublicElicitation[] {
  releaseStuckElicitations(db);
  const rows = db
    .query<
      {
        id: string;
        server_id: string;
        server_name: string;
        session_key: string;
        created_at: string;
        error: string | null;
        manual_json: string;
      },
      []
    >(
      `SELECT e.id, e.server_id, s.name AS server_name, e.session_key, e.created_at, e.error, e.manual_json
     FROM mcp_elicitations e JOIN mcp_servers s ON s.id = e.server_id
     WHERE e.status = 'pending' ORDER BY e.created_at ASC LIMIT 20`,
    )
    .all();
  return rows.map((row) => ({
    id: row.id,
    serverId: row.server_id,
    serverName: row.server_name,
    sessionKey: row.session_key,
    createdAt: row.created_at,
    error: row.error,
    requests: viewsFor(parseJsonObject(row.manual_json)),
  }));
}

export function claimElicitation(
  db: Db,
  id: string,
): {
  id: string;
  serverId: string;
  inboxId: string;
  sessionKey: string;
  method: string;
  params: JsonObject;
  manual: JsonObject;
  auto: JsonObject;
  requestState?: string;
} | null {
  releaseStuckElicitations(db);
  const now = nowIso();
  const row = db
    .query<
      {
        id: string;
        server_id: string;
        inbox_id: string;
        session_key: string;
        method: string;
        params_json: string;
        manual_json: string;
        auto_json: string;
        request_state: string | null;
      },
      [string, string]
    >(
      `UPDATE mcp_elicitations SET status = 'submitting', updated_at = ?
     WHERE id = ? AND status = 'pending'
     RETURNING *`,
    )
    .get(now, id);
  if (!row) return null;
  return {
    id: row.id,
    serverId: row.server_id,
    inboxId: row.inbox_id,
    sessionKey: row.session_key,
    method: row.method,
    params: parseJsonObject(row.params_json),
    manual: parseJsonObject(row.manual_json),
    auto: parseJsonObject(row.auto_json),
    ...(row.request_state ? { requestState: row.request_state } : {}),
  };
}

export function restoreElicitation(db: Db, id: string, error: string): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'pending', error = ?, updated_at = ? WHERE id = ? AND status = 'submitting'`,
  ).run(error.slice(0, 300), nowIso(), id);
}

/** Nobody waits for the answer any more, so the operator is not asked for it either. */
export function closeElicitation(db: Db, id: string, reason: string): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'failed', error = ?, updated_at = ? WHERE id = ? AND status IN ('pending','submitting')`,
  ).run(reason.slice(0, 300), nowIso(), id);
}

/** The operator's answers, in the shape the server asked for them. Throws what is missing or not allowed. */
export function buildInputResponses(manual: JsonObject, answers: unknown): JsonObject {
  if (!isRecord(answers)) throw new McpConfigError("answers must be an object");
  return Object.fromEntries(
    Object.entries(manual).map(([key, request]) => [key, responseTo(request, recordOrEmpty(answers[key]))]),
  );
}

function responseTo(request: unknown, answer: JsonObject): JsonObject {
  if (!isRecord(request)) throw new McpConfigError("elicitation request is invalid");
  const { mode, requestedSchema } = recordOrEmpty(request["params"]);
  const { action, text } = answer;
  switch (request["method"]) {
    case "elicitation/create":
      if (action === "decline" || action === "cancel") return { action };
      if (mode !== "url") return { action: "accept", content: formContent(requestedSchema, answer) };
      if (action !== "accept") throw new McpConfigError("URL elicitation needs accept, decline, or cancel");
      return { action };
    case "sampling/createMessage":
      if (typeof text !== "string" || !text.trim()) throw new McpConfigError("sampling response is required");
      return {
        role: "assistant",
        content: { type: "text", text: text.slice(0, 8000) },
        model: "operator",
        stopReason: "endTurn",
      };
    default:
      throw new McpConfigError("unsupported elicitation request");
  }
}

function formContent(schema: unknown, answer: JsonObject): JsonObject {
  const content: JsonObject = {};
  const { properties } = recordOrEmpty(schema);
  for (const field of fieldsFor(schema)) {
    const value = answer[field.name];
    if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
      if (field.required && field.type !== "boolean") throw new McpConfigError(`${field.name} is required`);
      // An unticked box that the server did not require is no answer, not "no".
      if (!field.required) continue;
    }
    const given = coerceField(field, value);
    checkLimits(field.name, recordOrEmpty(recordOrEmpty(properties)[field.name]), given);
    content[field.name] = given;
  }
  return content;
}

/** Said while the operator can still correct it: a server that gets such an answer fails the whole call. */
function checkLimits(name: string, property: JsonObject, value: unknown): void {
  const { minimum, maximum, minLength, maxLength } = property;
  const outside = (size: number, least: unknown, most: unknown, unit: string) => {
    if (typeof least === "number" && size < least) throw new McpConfigError(`${name} must be at least ${least}${unit}`);
    if (typeof most === "number" && size > most) throw new McpConfigError(`${name} must be at most ${most}${unit}`);
  };
  if (typeof value === "number") outside(value, minimum, maximum, "");
  if (typeof value === "string") outside(Array.from(value).length, minLength, maxLength, " characters long");
}

function coerceField(field: ElicitationField, value: unknown): unknown {
  if (field.type === "boolean") return value === true || value === "true";
  if (field.type === "number" || field.type === "integer") {
    const number = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(number)) throw new McpConfigError(`${field.name} must be a number`);
    if (field.type === "integer" && !Number.isInteger(number))
      throw new McpConfigError(`${field.name} must be an integer`);
    return number;
  }
  if (field.multiple) {
    if (!isStringArray(value)) throw new McpConfigError(`${field.name} must be a list`);
    if (field.enumValues && !value.every((item) => field.enumValues?.includes(item)))
      throw new McpConfigError(`${field.name} has a value that is not allowed`);
    return value;
  }
  if (typeof value !== "string") throw new McpConfigError(`${field.name} must be a string`);
  if (field.enumValues && !field.enumValues.includes(value))
    throw new McpConfigError(`${field.name} is not an allowed value`);
  return value.slice(0, 4000);
}

export function finishElicitation(db: Db, id: string, result: unknown): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'done', result_json = ?, error = NULL, updated_at = ? WHERE id = ?`,
  ).run(JSON.stringify(result), nowIso(), id);
}

function releaseStuckElicitations(db: Db): void {
  const cutoff = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  db.query(
    `UPDATE mcp_elicitations SET status = 'pending', updated_at = ? WHERE status = 'submitting' AND updated_at <= ?`,
  ).run(nowIso(), cutoff);
}

export function viewsFor(manual: JsonObject): ElicitationRequestView[] {
  const views: ElicitationRequestView[] = [];
  for (const [key, request] of Object.entries(manual)) {
    if (!isRecord(request)) continue;
    const { params: rawParams } = request;
    const params = recordOrEmpty(rawParams);
    const { requestedSchema } = params;
    const method = stringField(request, "method") ?? "unknown";
    const message = stringField(params, "message");
    const mode = stringField(params, "mode");
    const url = stringField(params, "url");
    const view: ElicitationRequestView = { key, method };
    if (message !== undefined) view.message = message.slice(0, 1000);
    if (mode !== undefined) view.mode = mode;
    if (url !== undefined) view.url = url.slice(0, 2000);
    if (method === "elicitation/create" && mode !== "url") view.fields = fieldsFor(requestedSchema);
    if (method === "sampling/createMessage") view.prompt = samplingPrompt(params).slice(0, 2000);
    views.push(view);
  }
  return views;
}

const MAX_CHOICES = 40;

/** The values a field allows: a plain `enum`, perhaps with `enumNames`, or titled `oneOf` / `anyOf` entries. */
function choicesOf(schema: JsonObject): Pick<ElicitationField, "enumValues" | "enumTitles"> {
  const { enum: allowed, enumNames: names, oneOf: single, anyOf: several } = schema;
  const titled = Array.isArray(single) ? single : several;
  const all = Array.isArray(allowed)
    ? allowed.map((value: unknown, at) => ({ value, title: Array.isArray(names) ? (names[at] as unknown) : undefined }))
    : Array.isArray(titled)
      ? titled.map((item) => ({ value: recordOrEmpty(item)["const"], title: recordOrEmpty(item)["title"] }))
      : undefined;
  if (!all) return {};
  const choices = all
    .flatMap(({ value, title }) =>
      typeof value === "string" ? [{ value, title: typeof title === "string" ? title.slice(0, 120) : value }] : [],
    )
    .slice(0, MAX_CHOICES);
  return {
    enumValues: choices.map((choice) => choice.value),
    ...(choices.some((choice) => choice.title !== choice.value)
      ? { enumTitles: choices.map((choice) => choice.title) }
      : {}),
  };
}

function fieldsFor(schema: unknown): ElicitationField[] {
  const { properties, required: requiredNames } = recordOrEmpty(schema);
  if (!isRecord(properties)) return [];
  const required = new Set(
    Array.isArray(requiredNames) ? requiredNames.filter((item): item is string => typeof item === "string") : [],
  );
  const fields: ElicitationField[] = [];
  for (const [name, property] of Object.entries(properties)) {
    if (!isRecord(property)) continue;
    const title = stringField(property, "title");
    const multiple = stringField(property, "type") === "array";
    const choices = choicesOf(multiple ? recordOrEmpty(property["items"]) : property);
    fields.push({
      name,
      type: stringField(property, "type") ?? "string",
      required: required.has(name),
      ...(title !== undefined ? { title: title.slice(0, 120) } : {}),
      ...choices,
      ...(multiple ? { multiple } : {}),
    });
  }
  return fields;
}

function samplingPrompt(params: JsonObject): string {
  const { messages } = params;
  const bits: string[] = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const { content } = recordOrEmpty(message);
    const text = typeof content === "string" ? content : stringField(recordOrEmpty(content), "text");
    if (text !== undefined) bits.push(text);
  }
  return bits.join("\n");
}
