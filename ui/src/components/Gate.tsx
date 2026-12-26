import { useState } from "react";
import { useAuth } from "../lib/auth.js";
import { Field } from "./form.js";
import { Button } from "./primitives.js";

export function Gate() {
  const { state, signIn } = useAuth();
  const [secret, setSecret] = useState("");
  const whoami = state.phase === "gate" ? state.whoami : null;
  const error = state.phase === "gate" && state.error;
  const password = whoami?.passwordConfigured;
  const allowed =
    whoami?.loginAllowed &&
    (location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname));
  const name = whoami?.agentName ?? "Nightporter";
  return (
    <main className="gate">
      <form
        className="gate-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (allowed && secret.trim()) signIn(secret);
          setSecret("");
        }}
      >
        <span className="mark mark-big" aria-hidden="true" />
        <h1>{name}</h1>
        {!whoami ? (
          <p className="muted">Waiting for the agent.</p>
        ) : !allowed ? (
          <p className="muted">Sign in through localhost or Tailscale Serve.</p>
        ) : null}
        {error ? (
          <p className="gate-error" role="alert">
            {error}
          </p>
        ) : null}
        <Field
          label={password ? "Password" : "Operator secret"}
          help={
            whoami && !password
              ? "The value of APPROVAL_SECRET. To use a password instead, run nightporter auth setup on the agent's machine."
              : undefined
          }
        >
          <input
            type="password"
            autoComplete="current-password"
            disabled={!allowed}
            required
            spellCheck={false}
            // eslint-disable-next-line jsx-a11y/no-autofocus -- the gate has one field and nothing else to do.
            autoFocus
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
        </Field>
        <Button type="submit" variant="primary" size="large" disabled={!allowed || state.phase === "loading"}>
          Sign in
        </Button>
        {whoami?.tailscale.enabled ? (
          <p className="muted small">
            {whoami.tailscale.hostname ? (
              <>
                Open <span className="mono wrap">{whoami.tailscale.hostname}</span> to sign in with Tailscale.
              </>
            ) : (
              "Open this page at its tailnet address to sign in with Tailscale."
            )}
          </p>
        ) : null}
      </form>
    </main>
  );
}
