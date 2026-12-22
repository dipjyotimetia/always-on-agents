import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv6 } from "node:net";
import { errorMessage } from "../util/errors.js";

/**
 * Best-effort masking of personal data and credential-shaped strings in text
 * that telemetry exports. It runs after the secret broker's value-based
 * redaction (which knows the actual secrets) and before truncation.
 *
 * This is pattern matching, not a guarantee: names, postal addresses and free
 * text are not detected, and unusual formats slip through. Patterns are kept
 * conservative so ordinary numbers, ids, dates and timestamps stay readable.
 *
 * Every built-in pattern has bounded quantifiers, and callers cap the text they
 * pass in (telemetryMaxContentChars plus a small margin), so a scan is linear
 * in practice. Operator patterns are compiled as given; see loadRedactPatterns.
 */

export type MaskRule = {
  /** The placeholder type: [email], [phone], ... */
  name: string;
  pattern: RegExp;
  /** Return false to keep a match (e.g. a number that fails the Luhn check). */
  accept?: (match: string) => boolean;
  /** Keep a leading part of the match, such as `Authorization: ` or `password=`. */
  keep?: (match: string) => string;
};

function luhn(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index--) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function ibanValid(raw: string): boolean {
  const iban = raw.replace(/\s+/g, "").toUpperCase();
  if (iban.length < 15 || iban.length > 34) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of moved) {
    const code = char.charCodeAt(0);
    const value = code >= 65 ? String(code - 55) : char;
    for (const digit of value) remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
  }
  return remainder === 1;
}

function digitCount(text: string): number {
  let count = 0;
  for (const char of text) if (char >= "0" && char <= "9") count++;
  return count;
}

/** The leading `name: ` / `name=` part of an assignment-shaped match. */
function keepUntilValue(match: string): string {
  const found = /^[^:=]*[:=]\s*(?:bearer\s+|basic\s+|token\s+|digest\s+)?["']?/i.exec(match);
  return found ? found[0] : "";
}

export const BUILTIN_RULES: readonly MaskRule[] = [
  {
    name: "private_key",
    pattern:
      /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]{0,20000}?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g,
  },
  {
    name: "credential",
    // Authorization / Proxy-Authorization headers, in HTTP, JSON or code form.
    pattern:
      /\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer\s+|basic\s+|token\s+|digest\s+)?[^\s"',;]{4,4096}/gi,
    keep: keepUntilValue,
  },
  {
    name: "credential",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,4096}/g,
    keep: () => "Bearer ",
  },
  { name: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{5,4096}\.eyJ[A-Za-z0-9_-]{5,8192}\.[A-Za-z0-9_-]{5,4096}/g },
  {
    name: "credential",
    // user:password@ in a URL.
    pattern: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@:"']{1,256}:[^\s/@"']{1,256}(?=@)/gi,
    keep: (match) => match.slice(0, match.indexOf("://") + 3),
  },
  {
    name: "credential",
    // Credentials in a URL query string.
    pattern:
      /[?&](?:access_token|refresh_token|id_token|token|api_key|apikey|api-key|key|sig|signature|password|passwd|secret|client_secret|auth|code)=[^&#\s"'<>]{1,4096}/gi,
    keep: (match) => match.slice(0, match.indexOf("=") + 1),
  },
  {
    name: "api_key",
    pattern: new RegExp(
      [
        String.raw`\bsk-(?:proj-|ant-|lf-|svcacct-|admin-)?[A-Za-z0-9_-]{20,512}`,
        String.raw`\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,256}`,
        String.raw`\bgh[pousr]_[A-Za-z0-9]{30,255}`,
        String.raw`\bgithub_pat_[A-Za-z0-9_]{40,255}`,
        String.raw`\bglpat-[A-Za-z0-9_-]{20,255}`,
        String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,255}`,
        String.raw`\bxapp-[A-Za-z0-9-]{10,255}`,
        String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`,
        String.raw`\bAIza[0-9A-Za-z_-]{35}`,
        String.raw`\bnpm_[A-Za-z0-9]{36}`,
        String.raw`\bops_[A-Za-z0-9_-]{20,4096}`,
        String.raw`\bpk-lf-[A-Za-z0-9-]{16,255}`,
      ].join("|"),
      "g",
    ),
  },
  {
    name: "credential",
    // password=..., "api_key": "...", token: ... (the key name stays readable).
    pattern:
      /\b(?:password|passwd|pwd|passphrase|secret|client_secret|api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token)["']?\s{0,3}[:=]\s{0,3}["']?(?!\[)[^\s"'&,;}\]]{3,4096}/gi,
    keep: keepUntilValue,
  },
  {
    name: "email",
    pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}\b/g,
  },
  {
    name: "iban",
    pattern: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g,
    accept: ibanValid,
  },
  {
    name: "card",
    // 13 to 19 digits starting 2-6, optionally grouped by spaces or dashes, that pass Luhn.
    pattern: /\b[2-6](?:[ -]?\d){12,18}\b/g,
    accept: (match) => luhn(match.replace(/[ -]/g, "")),
  },
  {
    name: "ip",
    pattern: /\b(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\b/g,
  },
  {
    name: "ip",
    pattern:
      /(?<![0-9A-Fa-f:.])(?:[0-9A-Fa-f]{1,4}:){1,7}:?[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{1,4}){0,6}(?![0-9A-Fa-f:])/g,
    // Needs at least three groups (or ::), and must be a valid address: keeps 12:30:45 and a::b readable.
    accept: (match) =>
      isIPv6(match) &&
      (match.split(":").filter(Boolean).length >= 3 || match.includes("::")) &&
      /[0-9]/.test(match) &&
      match.length >= 6,
  },
  {
    name: "phone",
    // International form: + country code, 8 to 15 digits in all.
    pattern: /(?<![\w+])\+\d[\d ().-]{6,22}\d\b/g,
    accept: (match) => {
      const count = digitCount(match);
      return count >= 8 && count <= 15;
    },
  },
  {
    name: "phone",
    // North American (555) 123-4567, 555-123-4567, 555.123.4567, and national 0xx xxxx xxxx forms.
    // Plain digit runs are left alone, so ids and timestamps are not touched.
    pattern:
      /(?<![\w.-])(?:\(\d{3}\) ?\d{3}[ .-]\d{4}|\d{3}[ .-]\d{3}[ .-]\d{4}|0\d{2,4}[ -]\d{3,4}[ -]\d{3,4})(?![\w]|[.-]\d)/g,
  },
];

export type Replacer = (rule: string, match: string) => string;

const placeholder: Replacer = (rule) => `[${rule}]`;

/** Apply rules in order; each match becomes the replacer's output (after any kept prefix). */
export function applyRules(text: string, rules: readonly MaskRule[], replace: Replacer = placeholder): string {
  let out = text;
  for (const rule of rules) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, (match: string) => {
      if (rule.accept && !rule.accept(match)) return match;
      const kept = rule.keep ? rule.keep(match) : "";
      if (kept && kept.length >= match.length) return match;
      return `${kept}${replace(rule.name, match.slice(kept.length))}`;
    });
  }
  return out;
}

/* ---------- operator patterns ---------- */

export type PatternLoad = { rules: MaskRule[]; errors: string[] };

const NAME = /^[a-z][a-z0-9_]{0,30}$/;
const MAX_PATTERN = 500;

/**
 * Parse TELEMETRY_REDACT_PATTERNS_FILE: one JavaScript regex per line, or
 * `name=regex` (name: lowercase letters, digits, _), `#` comments. A line
 * starting `(?i)` is case-insensitive. Invalid lines are reported, not fatal.
 * Patterns that match the empty string, are longer than 500 characters or nest
 * quantifiers like (a+)+ are refused, as a guard against runaway matching.
 */
export function parseRedactPatterns(text: string): PatternLoad {
  const rules: MaskRule[] = [];
  const errors: string[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const parsed = parsePatternLine(line);
    if (typeof parsed === "string") errors.push(`line ${index + 1}: ${parsed}`);
    else rules.push(parsed);
  });
  return { rules, errors };
}

/** One pattern line as a rule, or the reason it was refused. */
function parsePatternLine(line: string): MaskRule | string {
  const eq = line.indexOf("=");
  const named = eq > 0 && NAME.test(line.slice(0, eq));
  const name = named ? line.slice(0, eq) : "redacted";
  let source = named ? line.slice(eq + 1) : line;
  let flags = "g";
  if (source.startsWith("(?i)")) {
    source = source.slice(4);
    flags = "gi";
  }
  if (!source) return "empty pattern";
  if (source.length > MAX_PATTERN) return `pattern longer than ${MAX_PATTERN} characters`;
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/.test(source)) {
    return "nested quantifier (like (a+)+) could run for a very long time; rewrite it";
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(source, flags);
  } catch (error) {
    return errorMessage(error);
  }
  if (pattern.test("")) return "pattern matches the empty string";
  pattern.lastIndex = 0;
  return { name, pattern };
}

export function loadRedactPatterns(file: string | undefined): PatternLoad {
  if (!file) return { rules: [], errors: [] };
  try {
    return parseRedactPatterns(readFileSync(file, "utf8"));
  } catch (error) {
    return { rules: [], errors: [`${file}: ${errorMessage(error)}`] };
  }
}

/* ---------- maskers ---------- */

export type Masker = {
  /** Mask text with typed placeholders: [email], [phone], [card], ... */
  text(value: string): string;
  /**
   * Mask an identifier (a session key, a source name) so it stays stable:
   * each match becomes [type:hash], keyed, so grouping by session still works.
   */
  identifier(value: string): string;
};

export function createMasker(opts: { pii: boolean; extra: readonly MaskRule[]; hashKey: string }): Masker {
  const rules = [...(opts.pii ? BUILTIN_RULES : []), ...opts.extra];
  const hashed: Replacer = (rule, match) =>
    `[${rule}:${createHmac("sha256", opts.hashKey).update(match).digest("hex").slice(0, 8)}]`;
  return {
    text: (value) => (rules.length ? applyRules(value, rules) : value),
    identifier: (value) => (rules.length ? applyRules(value, rules, hashed) : value),
  };
}
