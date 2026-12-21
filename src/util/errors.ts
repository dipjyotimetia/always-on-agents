/** The message of a thrown value, whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A bad request from whoever called the store: an unknown name, an invalid
 * path, a conflict with current state. The HTTP layer maps it to `status`;
 * tools show the message as is.
 */
export class InputError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(message: string, status: 400 | 404 | 409 = 400) {
    super(message);
    this.name = "InputError";
    this.status = status;
  }
}
