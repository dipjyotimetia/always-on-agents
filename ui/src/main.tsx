import "./theme-boot.js";
import "@fontsource-variable/geist/index.css";
import "@fontsource-variable/geist-mono/index.css";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/components.css";
import "./styles/views.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { ApiError } from "./lib/api.js";
import { parseHash } from "./lib/route.js";
import { preloadView } from "./view-registry.js";

// Fetched beside the sign-in check, not after it.
preloadView(parseHash(window.location.hash).view);

const client = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 2_000,
      refetchOnWindowFocus: true,
      // Always ask: the server may be this machine, and a button that waits for a network says nothing.
      networkMode: "always",
      refetchOnReconnect: true,
      // A 4xx will not get better by asking again.
      retry: (failures, error) => !(error instanceof ApiError && error.status < 500) && failures < 2,
    },
    // Otherwise an approval pressed without a network is held back in silence, and sent whenever one returns.
    mutations: { networkMode: "always" },
  },
});

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <App />
      </QueryClientProvider>
    </StrictMode>,
  );
}
