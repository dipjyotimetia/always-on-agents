import type { Plugin } from "../types.js";
import { createXPlugin } from "./x/plugin.js";

/** Plugins that ship with the runtime. None does anything until plugins.json turns it on. */
export const builtinPlugins: readonly Plugin[] = [createXPlugin()];
