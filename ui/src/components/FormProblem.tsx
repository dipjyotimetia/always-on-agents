import { errorText } from "../lib/api.js";

/** Why the last try of a form was refused, beside its button until the next try: the toast that says it first is gone in seconds. */
export function FormProblem({ action }: { action: { isError: boolean; error: unknown } }) {
  return action.isError ? (
    <div className="stack">
      <p className="banner banner-bad wrap">That did not work: {errorText(action.error)}</p>
    </div>
  ) : null;
}
