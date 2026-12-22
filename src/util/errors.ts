/** The message of a thrown value, whatever was thrown. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The error itself, or an Error around a thrown value that is not one. */
export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

/**
 * An error whose message a remote server or page may have written. Whoever shows it
 * to the model must wrap it as data and mark the session as untrusted.
 */
export class UntrustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UntrustedError";
  }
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
