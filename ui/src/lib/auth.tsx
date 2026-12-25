import { useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import type { Operator, WhoamiResponse } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { ApiError, call, onUnauthorized } from "./api.js";
import { clearDrafts } from "./drafts.js";
import { isRecord } from "./guards.js";

export type AuthState =
  | { phase: "loading" }
  | { phase: "gate"; whoami: WhoamiResponse | null; error: string | null }
  | { phase: "ready"; whoami: WhoamiResponse; operator: Operator };

type AuthContextValue = {
  state: AuthState;
  signIn(secret: string): void;
  signOut(): void;
  /** The server no longer accepts the session. Unsent messages stay for the next sign-in. */
  expire(): void;
};

const RETRY_MS = 3_000;

const AuthContext = createContext<AuthContextValue | null>(null);

function isWhoami(value: unknown): value is WhoamiResponse {
  return isRecord(value) && typeof value["agentName"] === "string" && "operator" in value;
}

async function fetchWhoami(): Promise<WhoamiResponse | null> {
  try {
    // Checked at runtime too: this is the first response, and it decides between the gate and the shell.
    const body: unknown = await call(api.whoami, {});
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
    setState({ phase: "gate", whoami, error: whoami ? null : "Cannot reach the server. Trying again…" });
  }, []);

  const lock = useCallback(
    (error: string | null, known: WhoamiResponse | null = null) => {
      queryClient.clear();
      setState((current) => ({ phase: "gate", whoami: current.phase === "loading" ? known : current.whoami, error }));
    },
    [queryClient],
  );

  const whoami = state.phase === "ready" ? state.whoami : null;
  const signOut = useCallback(async () => {
    clearDrafts();
    // The shell closes first. Its live feed could ask for something just as the session ends, and the
    // refusal would tell someone who signed out that their session had ended.
    flushSync(() => setState({ phase: "loading" }));
    await queryClient.cancelQueries();
    try {
      await call(api.logout, {});
      return lock(null, whoami);
    } catch {
      // A local lock cannot revoke an HttpOnly cookie while offline.
    }
    lock("Sign-out could not be confirmed. Reconnect and retry or revoke sessions from the CLI.", whoami);
  }, [lock, queryClient, whoami]);

  const signIn = useCallback(
    async (password: string) => {
      if (state.phase !== "gate") return;
      setState({ phase: "loading" });
      try {
        await call(api.login, { body: { password } });
        return await boot();
      } catch (failure) {
        const error = !(failure instanceof ApiError)
          ? "Cannot reach the server. Try again."
          : failure.is("rate_limited")
            ? "Too many attempts. Try again in a minute."
            : failure.is("forbidden")
              ? "Open this page through localhost or Tailscale Serve."
              : "Sign-in failed. Check your credentials and try again.";
        // Not an updater: the state is "loading" by now, and this goes back to the gate as it was.
        // eslint-disable-next-line bun/react-prefer-updater-function -- see above
        setState({ ...state, error });
      }
    },
    [boot, state],
  );

  const expire = useCallback(() => lock("Session ended. Sign in again."), [lock]);

  useEffect(() => {
    onUnauthorized(expire);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- it sets state only once the server answered
    void boot();
  }, [boot, expire]);

  // The gate can do nothing before the server has said how to sign in.
  useEffect(() => {
    if (state.phase !== "gate" || state.whoami) return;
    const timer = setTimeout(() => void boot(), RETRY_MS);
    return () => clearTimeout(timer);
  }, [boot, state]);

  const value = useMemo(() => ({ state, signIn, signOut, expire }), [state, signIn, signOut, expire]);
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
