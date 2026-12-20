import { applyTheme, readTheme } from "./lib/theme.js";

// Imported first by main.tsx, so a stored theme applies before React renders.
applyTheme(readTheme());
