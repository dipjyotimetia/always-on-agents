import { useState } from "react";
import { useAuth } from "../lib/auth.js";
import { Button } from "./primitives.js";

/** Sign-in with the operator secret. Under Tailscale sign-in it explains how to skip it. */
export function Gate() {
  const { state, signIn } = useAuth();
  const [secret, setSecret] = useState("");
  const whoami = state.phase === "gate" ? state.whoami : null;
  const rejected = state.phase === "gate" && state.rejected;
  const name = whoami?.agentName ?? "always-on";
  return (
    <main className="gate">
      <form
        className="gate-card"
        onSubmit={(event) => {
          event.preventDefault();
          if (secret.trim()) signIn(secret);
          setSecret("");
        }}
      >
        <span className="mark mark-big" aria-hidden="true" />
        <div>
          <h1>{name}</h1>
          <p className="muted">Enter the operator secret (APPROVAL_SECRET) to open the control panel.</p>
        </div>
        {rejected ? <p className="gate-error" role="alert">That secret was not accepted.</p> : null}
        <label className="field">
          <span>Operator secret</span>
          <input
            type="password"
            autoComplete="current-password"
            required
            spellCheck={false}
            // biome-ignore lint/a11y/noAutofocus: the gate has one field and nothing else to do.
            autoFocus
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
        </label>
        <Button type="submit" variant="primary" size="large" disabled={state.phase === "loading"}>Unlock</Button>
        {whoami?.tailscale.enabled ? (
          <p className="muted small">
            Tailscale sign-in is enabled. Open this page through your tailnet address
            {whoami.tailscale.hostname ? <> (<span className="mono">{whoami.tailscale.hostname}</span>)</> : null} as a listed
            user to skip the secret.
          </p>
        ) : null}
      </form>
    </main>
  );
}
