import { useState } from "react";
import { useAuth } from "../lib/auth.js";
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
        <div>
          <h1>{name}</h1>
          <p className="muted">
            {!whoami
              ? "Waiting for the agent."
              : !allowed
                ? "Sign in through localhost or Tailscale Serve."
                : password
                  ? "Sign in to the control panel."
                  : "Use APPROVAL_SECRET or run nightporter auth setup to create a password."}
          </p>
        </div>
        {error ? (
          <p className="gate-error" role="alert">
            {error}
          </p>
        ) : null}
        <label className="field">
          <span>{password ? "Password" : "Operator secret"}</span>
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
        </label>
        <Button type="submit" variant="primary" size="large" disabled={!allowed || state.phase === "loading"}>
          Unlock
        </Button>
        {whoami?.tailscale.enabled ? (
          <p className="muted small">
            Tailscale sign-in is enabled. Open this page through your tailnet address
            {whoami.tailscale.hostname ? (
              <>
                {" "}
                (<span className="mono">{whoami.tailscale.hostname}</span>)
              </>
            ) : null}{" "}
            as a listed user to sign in automatically.
          </p>
        ) : null}
      </form>
    </main>
  );
}
