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

/** Without news for this long, a request is given up. */
const REQUEST_TIMEOUT_MS = 120_000;
/** With progress reports, a request may take this long. */
const LONGEST_REQUEST_MS = 30 * 60_000;

/** For a request to a server, remote or local. */
export const requestOptions = (signal?: AbortSignal) => ({
  ...(signal ? { signal } : {}),
  timeout: REQUEST_TIMEOUT_MS,
  maxTotalTimeout: LONGEST_REQUEST_MS,
  resetTimeoutOnProgress: true,
  // Asking for progress is what makes a server report it, and each report extends the wait.
  onprogress: () => undefined,
});
