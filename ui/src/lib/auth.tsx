import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Operator, WhoamiResponse } from "../../../src/http/ui/types.js";
import { authHeaders, onUnauthorized } from "./api.js";
import { isRecord } from "./guards.js";

export type AuthState =
  | { phase: "loading" }
  | { phase: "gate"; whoami: WhoamiResponse | null; error: string | null }
  | { phase: "ready"; whoami: WhoamiResponse; operator: Operator };

type AuthContextValue = {
  state: AuthState;
  signIn(secret: string): void;
  signOut(): void;
};

const AuthContext = createContext<AuthContextValue | null>(null);

function isWhoami(value: unknown): value is WhoamiResponse {
  return isRecord(value) && typeof value["agentName"] === "string" && "operator" in value;
}

async function fetchWhoami(): Promise<WhoamiResponse | null> {
  try {
    const res = await fetch("/api/whoami", { headers: authHeaders(), cache: "no-store" });
    const body: unknown = await res.json();
    return isWhoami(body) ? body : null;
  } catch {
    return null;
  }
}

/** Decides between the sign-in gate and the shell, from /api/whoami. */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ phase: "loading" });
  const queryClient = useQueryClient();

  const boot = useCallback(async () => {
    const whoami = await fetchWhoami();
    if (whoami) document.title = `${whoami.agentName} · Control`;
    if (whoami?.operator) {
      setState({ phase: "ready", whoami, operator: whoami.operator });
      return;
    }
    setState({ phase: "gate", whoami, error: whoami ? null : "Cannot reach the server. Reload to retry." });
  }, []);

  const lock = useCallback((error: string | null) => {
    queryClient.clear();
    setState((current) => ({ phase: "gate", whoami: current.phase === "loading" ? null : current.whoami, error }));
  }, [queryClient]);

  const signOut = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST", headers: authHeaders(true), body: "{}" });
      if (res.ok) return lock(null);
    } catch {
      // A local lock cannot revoke an HttpOnly cookie while offline.
    }
    lock("Sign-out could not be confirmed. Reconnect and retry or revoke sessions from the CLI.");
  }, [lock]);

  const signIn = useCallback(async (password: string) => {
    if (state.phase !== "gate") return;
    setState({ phase: "loading" });
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST", headers: authHeaders(true), body: JSON.stringify({ password }),
      });
      if (res.ok) return await boot();
      const error = res.status === 429 ? "Too many attempts. Try again in a minute."
        : res.status === 403 ? "Open this page through localhost or Tailscale Serve."
        : "Sign-in failed. Check your credentials and try again.";
      setState({ ...state, error });
    } catch {
      setState({ ...state, error: "Cannot reach the server. Try again." });
    }
  }, [boot, state]);

  useEffect(() => {
    onUnauthorized(() => lock("Session ended. Sign in again."));
    void boot();
  }, [boot, lock]);

  const value = useMemo(() => ({ state, signIn, signOut }), [state, signIn, signOut]);
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth outside AuthProvider");
  return value;
}

/** The signed-in operator; only for components inside the shell. */
export function useSession(): { whoami: WhoamiResponse; operator: Operator; signOut(): void } {
  const { state, signOut } = useAuth();
  if (state.phase !== "ready") throw new Error("useSession before sign-in");
  return { whoami: state.whoami, operator: state.operator, signOut };
}
