// Tells the agent when a web page changes. Copy it to DATA_DIR/plugins/page-watch.ts
// and turn it on in DATA_DIR/plugins.json:
//
//   { "plugins": { "page-watch": { "settings": { "url": "https://example.com/status" } } } }
//
// The type import is erased when the file is loaded. For types in your editor, copy
// src/plugins/types.ts next to this file as plugin-api.ts.
// Every part a plugin can have is described in docs/plugins.md.
import type { Plugin } from "./plugin-api.ts";
import { createHash } from "node:crypto";

type Settings = { url: string };

const plugin: Plugin<Settings> = {
  apiVersion: 1,
  name: "page-watch",
  description: "Tells the agent when a web page changes",
  instruction: "Tell the operator in one sentence what the page says now, with its address.",
  settings: {
    parse(value) {
      const url = typeof value === "object" && value !== null && "url" in value ? value.url : undefined;
      if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error("url must be an http or https address");
      return { url };
    },
  },
  setup({ settings, state, emit, transaction }) {
    return {
      poll: {
        everySeconds: 300,
        async run(signal) {
          const response = await fetch(settings.url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
          // A thrown error is shown in the control UI, and the check is tried again later.
          if (!response.ok) throw new Error(`${settings.url} answered HTTP ${response.status}`);
          const text = (await response.text())
            .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          const hash = createHash("sha256").update(text).digest("hex");
          const before = state.get("hash");
          if (hash === before) return;
          // Remember it and report it together, so a crash in between does neither.
          transaction(() => {
            state.set("hash", hash);
            // The first check only learns what the page looks like.
            if (before === undefined) return;
            emit({
              id: `${Date.now()}`, topic: "changes", title: `${settings.url} changed`,
              data: { url: settings.url, text: text.slice(0, 8_000) },
            });
          });
        },
      },
      status: () => [{ label: "Watching", value: settings.url }],
    };
  },
};

export default plugin;
