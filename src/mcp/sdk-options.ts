import type { jsonSchemaValidator } from "@modelcontextprotocol/client";

/** Settings every MCP client here is made with. */

/** The SDK's own logging: its messages can name addresses and tokens' owners. */
export const quiet = { debug() {}, warn() {}, error() {} };

const anyShape = <T>(_value: unknown): _value is T => true;

/**
 * Results become text for the model, so nothing here relies on a tool's output schema.
 * Checking it would run the server's regular expressions over the server's text, and one
 * such pair can hold up the whole process for good.
 */
export const uncheckedOutput: jsonSchemaValidator = {
  getValidator:
    <T>() =>
    (input: unknown) =>
      anyShape<T>(input)
        ? { valid: true, data: input, errorMessage: undefined }
        : { valid: false, data: undefined, errorMessage: "" },
};
