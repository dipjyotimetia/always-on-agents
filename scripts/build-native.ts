#!/usr/bin/env bun
/**
 * Compile the CLI into a standalone executable with the control UI embedded.
 *
 *   bun run build:ui
 *   bun scripts/build-native.ts [--target bun-linux-x64] [--outfile dist/native/nightporter]
 *                               [--version 0.1.0] [--commit <sha>] [--ui-dir dist/ui]
 *
 * The UI is read from dist/ui (Vite output). Every file under dist/ui/assets is
 * embedded, and every asset referenced from index.html, a stylesheet or a script
 * chunk must be among them, so a missing font, icon or lazy chunk fails the
 * build rather than a request after release. The version and source revision
 * are stamped into the executable (nightporter --version, nightporter version).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { recordOrEmpty, stringField, tryParseJson } from "../src/util/json.js";

const ROOT = path.resolve(import.meta.dir, "..");
const ALLOWED = new Set([".js", ".css", ".svg", ".png", ".webmanifest", ".woff2", ".map"]);
const TARGETS: readonly Bun.Build.CompileTarget[] = [
  "bun-linux-x64",
  "bun-linux-x64-baseline",
  "bun-linux-arm64",
  "bun-darwin-x64",
  "bun-darwin-x64-baseline",
  "bun-darwin-arm64",
];

function fail(message: string): never {
  console.error(`build-native: ${message}`);
  process.exit(1);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) fail(`${name} needs a value`);
  return value;
}

function hostTarget(): string {
  const os = process.platform === "darwin" ? "darwin" : process.platform === "linux" ? "linux" : undefined;
  const arch = process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : undefined;
  if (!os || !arch) fail(`unsupported host ${process.platform}/${process.arch}; pass --target`);
  return `bun-${os}-${arch}`;
}

function packageVersion(): string {
  return (
    stringField(recordOrEmpty(tryParseJson(readFileSync(path.join(ROOT, "package.json"), "utf8"))), "version") ??
    fail("package.json has no version")
  );
}

function gitCommit(): string {
  if (process.env["GITHUB_SHA"]) return process.env["GITHUB_SHA"];
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/** Asset names referenced by a text file: assets/NAME (absolute or relative to the base) or ./NAME. */
export function referencedAssets(text: string): Set<string> {
  const names = new Set<string>();
  for (const match of text.matchAll(/(?:\bassets\/|\.\/)([\w.-]+\.(?:js|css|svg|png|webmanifest|woff2))\b/g)) {
    if (match[1]) names.add(match[1]);
  }
  return names;
}

export function collectUi(uiDir: string): { index: Buffer; assets: Map<string, Buffer> } {
  const indexPath = path.join(uiDir, "index.html");
  if (!existsSync(indexPath)) fail(`${indexPath} is missing; run bun run build:ui first`);
  const index = readFileSync(indexPath);
  const assetsDir = path.join(uiDir, "assets");
  if (!existsSync(assetsDir)) fail(`${assetsDir} is missing`);

  const assets = new Map<string, Buffer>();
  for (const name of readdirSync(assetsDir)) {
    const full = path.join(assetsDir, name);
    if (!statSync(full).isFile()) fail(`unexpected directory ${full}; the server serves a flat assets directory`);
    if (!ALLOWED.has(path.extname(name)))
      fail(`${name} has a type the server will not serve (${[...ALLOWED].join(", ")})`);
    if (path.extname(name) === ".map") continue; // Source maps stay out of release executables.
    assets.set(name, readFileSync(full));
  }

  const fromIndex = referencedAssets(index.toString("utf8"));
  if (fromIndex.size === 0) fail("index.html references no /ui/assets/ files; is this the Vite build?");
  const missing = new Set<string>();
  const check = (names: Set<string>) => {
    for (const name of names) if (!assets.has(name)) missing.add(name);
  };
  check(fromIndex);
  for (const [name, body] of assets) {
    if (name.endsWith(".js") || name.endsWith(".css")) check(referencedAssets(body.toString("utf8")));
  }
  if (missing.size) fail(`referenced assets are missing from ${assetsDir}: ${[...missing].join(", ")}`);
  return { index, assets };
}

/**
 * Files that a library reads from its own folder at run time. That folder is only on the machine that built
 * the executable, so here the bundler gets to see them and puts them in.
 */
export function embedLibraryFiles(source: string): string {
  return source
    .replace(/require\([\w.]+\.join\(packageRoot, "(package|browsers)\.json"\)\)/g, 'require("../$1.json")')
    .replace("require('path').join(__dirname, 'core_bg.wasm')", 'require("./core_bg.wasm")');
}

const libraryFiles: Bun.BunPlugin = {
  name: "library-files",
  setup(build) {
    const filter = /[\\/](playwright-core[\\/]lib|@1password[\\/]sdk-core[\\/]nodejs)[\\/][^\\/]+\.js$/;
    build.onLoad({ filter }, async ({ path: file }) => ({
      contents: embedLibraryFiles(await Bun.file(file).text()),
      loader: "js",
    }));
  },
};

/** Libraries whose folder is still named in the executable. Playwright names its own, for tools that are not used here. */
export function librariesLeftOut(executable: Buffer): string[] {
  const folder = `${path.join(ROOT, "node_modules")}${path.sep}`;
  const found = new Set<string>();
  for (let at = executable.indexOf(folder); at >= 0; at = executable.indexOf(folder, at + folder.length)) {
    const name = /^(@[\w.-]+[\\/])?[\w.-]+/.exec(
      executable.toString("latin1", at + folder.length, at + folder.length + 200),
    );
    if (name) found.add(name[0]);
  }
  found.delete("playwright-core");
  return [...found];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const wanted = flag(args, "--target") ?? hostTarget();
  const target = TARGETS.find((item) => item === wanted);
  if (!target) fail(`unsupported target ${wanted}; use one of ${TARGETS.join(", ")}`);
  const version = flag(args, "--version") ?? packageVersion();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) fail(`invalid version ${version}`);
  const commit = flag(args, "--commit") ?? gitCommit();
  const uiDir = path.resolve(flag(args, "--ui-dir") ?? path.join(ROOT, "dist/ui"));
  const outfile = path.resolve(
    flag(args, "--outfile") ??
      path.join(
        ROOT,
        "dist/native",
        `nightporter-${target
          .replace(/^bun-/, "")
          .replace(/-baseline$/, "")
          .replace("x64", "amd64")}`,
      ),
  );

  const { index, assets } = collectUi(uiDir);
  const genDir = path.join(ROOT, ".temp/native");
  rmSync(genDir, { recursive: true, force: true });
  mkdirSync(genDir, { recursive: true });
  const rel = (file: string) => JSON.stringify(path.relative(genDir, path.join(ROOT, file)).split(path.sep).join("/"));
  const entry = path.join(genDir, "entry.ts");
  writeFileSync(
    entry,
    [
      "// Generated by scripts/build-native.ts. Do not edit.",
      `import { registerBuildInfo } from ${rel("src/core/build-info.ts")};`,
      `import { registerEmbeddedUi } from ${rel("src/http/ui/embedded.ts")};`,
      `registerBuildInfo(${JSON.stringify({ version, commit, target })});`,
      `registerEmbeddedUi(${JSON.stringify(index.toString("base64"))}, ${JSON.stringify(
        [...assets].map(([name, body]) => [name, body.toString("base64")]),
      )});`,
      // Dynamic, so registration runs before the CLI module (and its main()) evaluates.
      `await import(${rel("src/cli.ts")});`,
      "",
    ].join("\n"),
  );

  mkdirSync(path.dirname(outfile), { recursive: true });
  const build = await Bun.build({
    entrypoints: [entry],
    compile: {
      target,
      outfile,
      // A service must not pick up .env or bunfig.toml from whatever directory it starts in.
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
    plugins: [libraryFiles],
    loader: { ".wasm": "file" },
    minify: { syntax: true, whitespace: true },
    // Parsed at build time, so commands start several times faster for about 27 MB more.
    // The entry point uses top-level await, which bytecode supports only as ESM.
    bytecode: true,
    format: "esm",
    throw: false,
  });
  for (const log of build.logs) console.error(log);
  if (!build.success) fail("bun build failed");

  const leftOut = librariesLeftOut(readFileSync(outfile));
  if (leftOut.length)
    fail(`${leftOut.join(", ")} would read files from ${ROOT}/node_modules at run time; add them to embedLibraryFiles`);

  const sizeMiB = Math.round(statSync(outfile).size / 104857.6) / 10;
  console.log(JSON.stringify({ outfile, target, version, commit, uiAssets: assets.size, sizeMiB }));
}

if (import.meta.main) await main();
