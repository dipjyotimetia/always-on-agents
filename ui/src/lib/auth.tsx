import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { Operator, WhoamiResponse } from "../../../src/http/ui/types.js";
import { authHeaders, getSecret, onUnauthorized, setSecret } from "./api.js";
import { isRecord } from "./guards.js";

export type AuthState =
  | { phase: "loading" }
  | { phase: "gate"; whoami: WhoamiResponse | null; rejected: boolean }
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
    const rejected = getSecret() !== "";
    if (rejected) setSecret("");
    setState({ phase: "gate", whoami, rejected });
  }, []);

  const signOut = useCallback(() => {
    setSecret("");
    queryClient.clear();
    setState((current) => ({ phase: "gate", whoami: current.phase === "loading" ? null : current.whoami, rejected: false }));
  }, [queryClient]);

  const signIn = useCallback((secret: string) => {
    setSecret(secret.trim());
    setState({ phase: "loading" });
    void boot();
  }, [boot]);

  useEffect(() => {
    onUnauthorized(signOut);
    void boot();
  }, [boot, signOut]);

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
