import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * The control UI build. Output goes to dist/ui, which src/http/ui/static.ts
 * serves under /ui with a CSP that allows scripts and styles from 'self' only,
 * so nothing here may produce inline code.
 */
export default defineConfig({
  root: here("."),
  base: "/ui/",
  plugins: [react()],
  build: {
    outDir: here("../dist/ui"),
    emptyOutDir: true,
    target: "es2022",
    // The first versions with light-dark(), which the design tokens are built on.
    cssTarget: ["chrome123", "edge123", "firefox121", "safari17.5"],
    assetsInlineLimit: 0,
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    sourcemap: false,
    reportCompressedSize: false,
    rolldownOptions: {
      input: { index: here("index.html"), sw: here("src/sw.ts") },
      // The service worker keeps its name: a browser looks for the next version where it found this one.
      output: { entryFileNames: ({ name }) => (name === "sw" ? "assets/sw.js" : "assets/[name]-[hash].js") },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    // Start the agent with ALLOWED_HOSTS=localhost:5173 so its Host and Origin checks accept the proxy.
    proxy: { "/api": { target: "http://127.0.0.1:8787" } },
  },
});
