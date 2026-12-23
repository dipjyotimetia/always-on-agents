import { McpConfigError } from "../mcp/protocol.js";
import { safeMcpMessage } from "../mcp/sdk.js";
import { InputError } from "../util/errors.js";
import { HttpError } from "./errors.js";

/** MCP settings errors are the operator's (400); anything else came from the server (502, message made safe). */
export async function mcp<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof McpConfigError) throw new HttpError(400, error.message);
    if (error instanceof HttpError || error instanceof InputError) throw error;
    throw new HttpError(502, safeMcpMessage(error));
  }
}
