/** The name without its vendor and variant, which OpenRouter adds: `openai/gpt-5.5:nitro` is `gpt-5.5`. */
const bare = (name: string) => (name.toLowerCase().split("/").at(-1) ?? "").replace(/:.*$/, "");

/**
 * Whether the model that answered is the one that was asked for. A dated snapshot of it is, and what a
 * `-latest` name stands for cannot be told. `claude-opus-5-6` is not a snapshot of `claude-opus-5`.
 */
export function isSameModel(requested: string, served: string): boolean {
  const [wanted, got] = [bare(requested), bare(served)];
  if (wanted === got || wanted.endsWith("-latest")) return true;
  return got.startsWith(`${wanted}-`) && /^(\d{8}|\d{4}-\d{2}-\d{2})$/.test(got.slice(wanted.length + 1));
}
