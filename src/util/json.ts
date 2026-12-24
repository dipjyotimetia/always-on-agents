import type { ZodError, ZodType } from "zod";

/**
 * Helpers for values whose shape is only known at run time: parsed JSON,
 * provider payloads and rows read back from SQLite text columns.
 */

/** A plain JSON object, as opposed to an array or a primitive. */
export type JsonObject = Record<string, unknown>;

/** Narrow an unknown value to a plain object, without a cast at the call site. */
export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The value itself when it is a plain object, otherwise `undefined`. */
export function asRecord(value: unknown): JsonObject | undefined {
  return isRecord(value) ? value : undefined;
}

/** The value itself when it is a plain object, otherwise an empty object. */
export function recordOrEmpty(value: unknown): JsonObject {
  return isRecord(value) ? value : {};
}

/** Parse JSON text into `unknown`, so callers must narrow before use. */
export function parseJson(text: string): unknown {
  const value: unknown = JSON.parse(text);
  return value;
}

/** Parse the text of a file that people edit by hand, so that a mistake in it is reported with its name. */
export function parseJsonFile(file: string, text: string): unknown {
  try {
    return parseJson(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

/** Parse JSON text, returning `undefined` instead of throwing on bad input. */
export function tryParseJson(text: string): unknown {
  try {
    return parseJson(text);
  } catch {
    return undefined;
  }
}

/** Parse JSON text that must hold an object; anything else becomes `{}`. */
export function parseJsonObject(text: string): JsonObject {
  return recordOrEmpty(tryParseJson(text));
}

/** A string field of an object, or `undefined` when missing or of another type. */
export function stringField(record: JsonObject, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/** Any value as text: text as it is, a missing value as "", and an object or list as JSON, never "[object Object]". */
export function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return typeof value === "number" || typeof value === "boolean" || typeof value === "bigint" ? `${value}` : "";
}

/** A number field of an object, or `undefined` when missing or not a finite number. */
export function numberField(record: JsonObject, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** True when every element of the value is a string. */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Parse an unknown payload with a zod schema. `label` is the whole phrase after
 * "unexpected", so callers keep their source name in the error text.
 */
export function expectShape<T>(schema: ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`unexpected ${label}: ${parsed.error.message.slice(0, 200)}`);
  return parsed.data;
}

/** What is wrong with a file the operator wrote, in one line: where, and why. */
export function problemsOf(error: ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`)
    .join("; ");
}
