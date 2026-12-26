import { Suspense, useDeferredValue, useEffect } from "react";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ErrorBoundary } from "./components/ErrorState.js";
import { Gate } from "./components/Gate.js";
import { ScreenSkeleton } from "./components/primitives.js";
import { Shell } from "./components/Shell.js";
import { ToastProvider } from "./components/Toasts.js";
import { AuthProvider, useAuth } from "./lib/auth.js";
import { LiveProvider } from "./lib/live.js";
import { VIEW_IDS, type ViewId } from "./lib/route.js";
import { useRoute } from "./lib/use-route.js";
import { preloadViews, VIEW_COMPONENTS } from "./view-registry.js";

/** The screens with a list beside its detail. */
const SPLIT_VIEWS: ReadonlySet<ViewId> = new Set(["sessions", "goals", "memory", "mcp", "webhooks", "checkpoints"]);

function Signed() {
  const { expire } = useAuth();
  const [route, navigate] = useRoute();
  // The bars follow a click at once; the old view stays until the next one is ready, so nothing flashes.
  const next = useDeferredValue(route);
  const shown = next.view === route.view ? route : next;
  const View = VIEW_COMPONENTS[shown.view];
  useEffect(() => preloadViews(VIEW_IDS), []);
  // A new view starts at its top.
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [shown.view]);
  return (
    <LiveProvider onUnauthorized={expire}>
      <Shell route={route} navigate={navigate} loading={shown !== route}>
        <ErrorBoundary resetKey={shown.view}>
          <Suspense fallback={<ScreenSkeleton split={SPLIT_VIEWS.has(shown.view)} />}>
            <View route={shown} navigate={navigate} />
          </Suspense>
        </ErrorBoundary>
      </Shell>
    </LiveProvider>
  );
}

function Root() {
  const { state } = useAuth();
  if (state.phase === "ready") return <Signed />;
  if (state.phase === "gate") return <Gate />;
  // Checking who this is takes a moment, and either answer looks different: a placeholder would only flash.
  return <main className="gate" aria-busy="true" />;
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
