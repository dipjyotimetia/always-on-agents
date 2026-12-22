import type { ComponentType } from "react";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ErrorBoundary } from "./components/ErrorState.js";
import { Gate } from "./components/Gate.js";
import { Skeleton } from "./components/primitives.js";
import { Shell } from "./components/Shell.js";
import { ToastProvider } from "./components/Toasts.js";
import { AuthProvider, useAuth } from "./lib/auth.js";
import { LiveProvider } from "./lib/live.js";
import type { ViewId, ViewProps } from "./lib/route.js";
import { useRoute } from "./lib/use-route.js";
import { Agents } from "./views/Agents.js";
import { Approvals } from "./views/Approvals.js";
import { Audit } from "./views/Audit.js";
import { Browser } from "./views/Browser.js";
import { Conversations } from "./views/Conversations.js";
import { Goals } from "./views/Goals.js";
import { Live } from "./views/Live.js";
import { Logs } from "./views/Logs.js";
import { McpServers } from "./views/McpServers.js";
import { Memory } from "./views/Memory.js";
import { Overview } from "./views/Overview.js";
import { Plugins } from "./views/Plugins.js";
import { Policy } from "./views/Policy.js";
import { Schedules } from "./views/Schedules.js";
import { Secrets } from "./views/Secrets.js";
import { System } from "./views/System.js";
import { Usage } from "./views/Usage.js";

const VIEW_COMPONENTS: Record<ViewId, ComponentType<ViewProps>> = {
  overview: Overview,
  live: Live,
  sessions: Conversations,
  approvals: Approvals,
  browser: Browser,
  goals: Goals,
  schedules: Schedules,
  agents: Agents,
  memory: Memory,
  mcp: McpServers,
  plugins: Plugins,
  usage: Usage,
  policy: Policy,
  secrets: Secrets,
  audit: Audit,
  logs: Logs,
  system: System,
};

function Signed() {
  const { signOut } = useAuth();
  const [route, navigate] = useRoute();
  const View = VIEW_COMPONENTS[route.view];
  return (
    <LiveProvider onUnauthorized={signOut}>
      <Shell route={route} navigate={navigate}>
        <ErrorBoundary resetKey={route.view}>
          <View route={route} navigate={navigate} />
        </ErrorBoundary>
      </Shell>
    </LiveProvider>
  );
}

function Root() {
  const { state } = useAuth();
  if (state.phase === "ready") return <Signed />;
  if (state.phase === "gate") return <Gate />;
  return (
    <main className="gate">
      <div className="gate-card"><Skeleton lines={3} /></div>
    </main>
  );
}

export function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <AuthProvider>
          <Root />
        </AuthProvider>
      </ConfirmProvider>
    </ToastProvider>
  );
}
