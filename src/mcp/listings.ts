import type { Client, RequestOptions } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { ToolDef, ToolInputSchema } from "../agent/types.js";
import { toolDescription } from "../policy/untrusted.js";
import { isRecord, recordOrEmpty, stringField, type JsonObject } from "../util/json.js";
import { McpConfigError } from "./protocol.js";

/** A server's resources and prompts, as two tools for the model, for remote and local servers alike. */

const RESOURCE_TOOL = "nightporter_read_resource";
const PROMPT_TOOL = "nightporter_get_prompt";

/** Which of the two a tool name stands for. */
export function listingMethod(tool: string): ListingRequest["method"] | undefined {
  if (tool === RESOURCE_TOOL) return "resources/read";
  return tool === PROMPT_TOOL ? "prompts/get" : undefined;
}

export type ListingRequest =
  | { method: "resources/read"; params: { uri: string } }
  | { method: "prompts/get"; params: { name: string; arguments?: Record<string, string> } };

/** What one of the two tools was called with, checked. */
export function listingRequest(method: ListingRequest["method"], args: JsonObject): ListingRequest {
  if (method === "resources/read") {
    const uri = stringField(args, "uri") ?? "";
    if (!uri) throw new McpConfigError("uri is required");
    return { method, params: { uri } };
  }
  const name = stringField(args, "name") ?? "";
  if (!name) throw new McpConfigError("name is required");
  const { arguments: given } = args;
  const parsed = z.record(z.string(), z.coerce.string()).safeParse(given);
  return { method, params: { name, ...(parsed.success ? { arguments: parsed.data } : {}) } };
}

export function readListing(
  client: Client,
  request: ListingRequest,
  options: RequestOptions,
  meta: { _meta?: Record<string, unknown> } = {},
): Promise<unknown> {
  return request.method === "resources/read"
    ? client.readResource({ ...request.params, ...meta }, options)
    : client.getPrompt({ ...request.params, ...meta }, options);
}

export async function listingTools(
  client: Client,
  server: string,
  nameOf: (tool: string) => string,
  offered: { resources: boolean; prompts: boolean },
  options: RequestOptions,
): Promise<ToolDef[]> {
  return [
    ...(offered.resources ? [await resourceTool(client, server, nameOf(RESOURCE_TOOL), options)] : []),
    ...(offered.prompts ? [await promptTool(client, server, nameOf(PROMPT_TOOL), options)] : []),
  ];
}

/** Up to 20 names for a description; a server may have thousands. */
const listed = (label: string, names: readonly string[]) =>
  names.length > 0 ? ` ${label}: ${names.slice(0, 20).map(toolDescription).join(", ")}` : "";

async function resourceTool(client: Client, server: string, name: string, options: RequestOptions): Promise<ToolDef> {
  const { resources } = await client.listResources(undefined, options).catch(() => ({ resources: [] }));
  const { resourceTemplates } = await client
    .listResourceTemplates(undefined, options)
    .catch(() => ({ resourceTemplates: [] }));
  const known =
    listed(
      "Known",
      resources.map((item) => item.uri),
    ) +
    listed(
      "Patterns, to fill in",
      resourceTemplates.map((item) => item.uriTemplate),
    );
  return {
    name,
    description: `[MCP ${server}] Read a resource.${known || " No names were advertised."}`.slice(0, 2000),
    inputSchema: {
      type: "object",
      properties: { uri: { type: "string", description: "Resource URI" } },
      required: ["uri"],
      additionalProperties: false,
    },
  };
}

async function promptTool(client: Client, server: string, name: string, options: RequestOptions): Promise<ToolDef> {
  const { prompts } = await client.listPrompts(undefined, options).catch(() => ({ prompts: [] }));
  const known = listed(
    "Known, with their arguments (? is optional)",
    prompts.map((prompt) => {
      const args = (prompt.arguments ?? []).map((item) => (item.required ? item.name : `${item.name}?`));
      return `${prompt.name}(${args.join(", ")})`;
    }),
  );
  return {
    name,
    description: `[MCP ${server}] Fetch a prompt template.${known || " No names were advertised."}`.slice(0, 2000),
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Prompt name" },
        arguments: { type: "object", additionalProperties: { type: "string" } },
      },
      required: ["name"],
      additionalProperties: false,
    },
  };
}

/** The schemas with the descriptions in them cleaned, at any depth: the model reads those too. */
function cleanSchemas(schemas: JsonObject): JsonObject {
  const clean = (value: unknown, key?: string): unknown => {
    if (typeof value === "string") return key === "description" || key === "title" ? toolDescription(value) : value;
    if (Array.isArray(value)) return value.map((item: unknown) => clean(item));
    return isRecord(value) ? cleanSchemas(value) : value;
  };
  return Object.fromEntries(Object.entries(schemas).map(([key, value]) => [key, clean(value, key)]));
}

/** A tool's input schema in the form every model provider takes. */
export function toolSchema(schema: unknown): ToolInputSchema {
  const { properties, required, additionalProperties, $defs, definitions } = recordOrEmpty(schema);
  return {
    type: "object",
    properties: isRecord(properties) ? cleanSchemas(properties) : {},
    ...(Array.isArray(required)
      ? { required: required.filter((item): item is string => typeof item === "string") }
      : {}),
    ...(typeof additionalProperties === "boolean" ? { additionalProperties } : {}),
    // What a $ref in the properties points to.
    ...(isRecord($defs) ? { $defs: cleanSchemas($defs) } : {}),
    ...(isRecord(definitions) ? { definitions: cleanSchemas(definitions) } : {}),
  };
}
