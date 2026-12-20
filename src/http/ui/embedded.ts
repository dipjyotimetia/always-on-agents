/**
 * Control UI files compiled into a standalone executable. scripts/build-native.ts
 * generates an entry point that registers them before the CLI loads, so the
 * executable serves the dashboard without dist/ui on disk.
 */
export interface UiBundle {
  index: Uint8Array;
  /** File name under /ui/assets/ to its bytes. */
  assets: ReadonlyMap<string, Uint8Array>;
}

let embedded: UiBundle | undefined;

export function registerEmbeddedUi(index: string, assets: ReadonlyArray<readonly [string, string]>): void {
  if (embedded) throw new Error("The embedded control UI is already registered.");
  embedded = {
    index: Buffer.from(index, "base64"),
    assets: new Map(assets.map(([name, body]) => [name, Buffer.from(body, "base64")])),
  };
}

export function embeddedUi(): UiBundle | undefined {
  return embedded;
}
