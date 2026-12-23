import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Compare two secrets in constant time. Both sides are hashed first, so the
 * comparison takes the same time whatever their lengths and never throws.
 */
export function secretsEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}
