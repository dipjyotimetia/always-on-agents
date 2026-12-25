import { randomUUID } from "node:crypto";
import { type Db, nowIso } from "../core/db.js";
import { showHidden } from "../http/ui/text.js";
import type {
  ElicitationField,
  ElicitationLimits,
  ElicitationRequestView,
  PublicElicitation,
} from "../http/ui/types.js";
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

/** Whether a question of this server waits in this conversation, so that the operator knows of it. */
export function asksAlready(db: Db, serverId: string, sessionKey: string): boolean {
  return (
    db
      .query("SELECT 1 FROM mcp_elicitations WHERE server_id = ? AND session_key = ? AND status = 'pending' LIMIT 1")
      .get(serverId, sessionKey) !== null
  );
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

/** At the start of the service: the runs that asked ended with the last process, and ask again when they are tried again. */
export function closeOldElicitations(db: Db): void {
  db.query(
    `UPDATE mcp_elicitations SET status = 'failed', error = 'the agent was restarted', updated_at = ? WHERE status IN ('pending','submitting')`,
  ).run(nowIso());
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
  for (const field of fieldsFor(schema)) {
    const value = answer[field.name];
    if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0)) {
      if (field.required && field.type !== "boolean") throw new McpConfigError(`${field.name} is required`);
      // An unticked box that the server did not require is no answer, not "no".
      if (!field.required) continue;
    }
    const given = coerceField(field, value);
    checkLimits(field, given);
    content[field.name] = given;
  }
  return content;
}

/** Said while the operator can still correct it: a server that gets such an answer fails the whole call. */
function checkLimits(field: ElicitationField, value: unknown): void {
  const { name, minimum, maximum, minLength, maxLength, minItems, maxItems, format } = field;
  const outside = (size: number, least: number | undefined, most: number | undefined, unit: string, before = "be") => {
    if (least !== undefined && size < least)
      throw new McpConfigError(`${name} must ${before} at least ${least}${unit}`);
    if (most !== undefined && size > most) throw new McpConfigError(`${name} must ${before} at most ${most}${unit}`);
  };
  if (typeof value === "number") outside(value, minimum, maximum, "");
  if (Array.isArray(value)) outside(value.length, minItems, maxItems, " chosen", "have");
  if (typeof value !== "string") return;
  outside(Array.from(value).length, minLength, maxLength, " characters long");
  if (format && !FORMATS[format].test(value)) throw new McpConfigError(`${name} must be ${FORMATS[format].is}`);
}

type Format = NonNullable<ElicitationLimits["format"]>;

const FORMATS: Record<Format, { is: string; test: (value: string) => boolean }> = {
  email: { is: "an email address", test: (value) => /^[^\s@]+@[^\s@]+$/.test(value) },
  uri: { is: "a full address such as https://example.com", test: (value) => URL.canParse(value) },
  date: { is: "a date such as 2026-01-31", test: (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && isDate(value) },
  "date-time": {
    is: "a date and time such as 2026-01-31T09:30:00Z",
    test: (value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(value) && isDate(value),
  },
};

const isFormat = (value: unknown): value is Format => typeof value === "string" && Object.hasOwn(FORMATS, value);

/** Date.parse moves 30 February into March, so the day has to come back as it was. */
function isDate(value: string): boolean {
  const day = value.slice(0, 10);
  const at = Date.parse(day);
  return !Number.isNaN(Date.parse(value)) && !Number.isNaN(at) && new Date(at).toISOString().startsWith(day);
}

const MAX_ANSWER = 4000;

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
  return value.slice(0, MAX_ANSWER);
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
    const description = stringField(property, "description");
    const multiple = stringField(property, "type") === "array";
    const choices = choicesOf(multiple ? recordOrEmpty(property["items"]) : property);
    const field: ElicitationField = {
      name,
      type: stringField(property, "type") ?? "string",
      required: required.has(name),
      ...(title !== undefined ? { title: title.slice(0, 120) } : {}),
      ...(description !== undefined ? { description: showHidden(description).slice(0, 500) } : {}),
      ...choices,
      ...(multiple ? { multiple } : {}),
      ...limitsOf(property),
    };
    const { default: given } = property;
    fields.push(isAnswer(field, given) ? { ...field, default: given } : field);
  }
  return fields;
}

function limitsOf(property: JsonObject): ElicitationLimits {
  const limits: ElicitationLimits = {};
  for (const key of ["minimum", "maximum"] as const) {
    const { [key]: limit } = property;
    if (typeof limit === "number" && Number.isFinite(limit)) limits[key] = limit;
  }
  for (const key of ["minLength", "maxLength", "minItems", "maxItems"] as const) {
    const { [key]: count } = property;
    if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) limits[key] = count;
  }
  const { format } = property;
  return isFormat(format) ? { ...limits, format } : limits;
}

/** Whether a server's default is one the operator could have given, and one that a form shows as it is. */
function isAnswer(field: ElicitationField, value: unknown): value is NonNullable<ElicitationField["default"]> {
  const numeric = field.type === "number" || field.type === "integer";
  // Without choices, the form has no place for a list.
  if (field.multiple && !field.enumValues) return false;
  if (
    typeof value !== (numeric ? "number" : field.type === "boolean" ? "boolean" : field.multiple ? "object" : "string")
  )
    return false;
  if (typeof value === "string" && (value.length > MAX_ANSWER || /[\t\r\n]/.test(value) || showHidden(value) !== value))
    return false;
  try {
    checkLimits(field, coerceField(field, value));
    return true;
  } catch {
    return false;
  }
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
