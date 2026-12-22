import { describe, expect, it } from "bun:test";
import { createMasker, parseRedactPatterns } from "../src/ops/redact.js";

const mask = createMasker({ pii: true, extra: [], hashKey: "test" });

describe("personal-data masker", () => {
  it("masks the formats it knows", () => {
    const cases: Array<[string, string]> = [
      ["write to alice.smith+tag@example.co.uk today", "write to [email] today"],
      ["call +1 (415) 555-0132", "call [phone]"],
      ["call 415-555-0132 or (415) 555-0132", "call [phone] or [phone]"],
      ["uk 020 7946 0958", "uk [phone]"],
      ["card 4111 1111 1111 1111.", "card [card]."],
      ["card 5500-0000-0000-0004", "card [card]"],
      ["iban GB82 WEST 1234 5698 7654 32", "iban [iban]"],
      ["from 192.168.1.20 and 2001:db8::8a2e:370:7334", "from [ip] and [ip]"],
      ["Authorization: Bearer abcdefghijklmnop", "Authorization: Bearer [credential]"],
      ["Authorization: Basic dXNlcjpwYXNz", "Authorization: Basic [credential]"],
      ["key sk-proj-abcdefghijklmnopqrstuvwxyz123", "key [api_key]"],
      ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "[api_key]"],
      ["AKIAIOSFODNN7EXAMPLE", "[api_key]"],
      ["password=hunter22 next", "password=[credential] next"],
      ['{"api_key": "abc-123"}', '{"api_key": "[credential]"}'],
      ["https://user:pw@host.example/x?token=abc&b=1", "https://[credential]@host.example/x?token=[credential]&b=1"],
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----", "[private_key]"],
    ];
    for (const [input, output] of cases) expect(mask.text(input)).toBe(output);
    expect(
      mask.text("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
    ).toBe("[jwt]");
  });

  it("leaves ordinary numbers, ids, dates, times and versions alone", () => {
    const ordinary = [
      "In 2025 we shipped 3 releases, 42 fixes, order #123456, total 1,234.56 USD at 10:30.",
      "timestamp 1700000000000 and 2026-12-20T10:20:30Z",
      "id 4111111111111112 fails the Luhn check",
      "version 1.2.3 and 10.4",
      "time 12:30:45 and ratio 3:2",
      "inputTokens: 120, tokens used 5000, max_tokens=300",
      "uuid 123e4567-e89b-12d3-a456-426614174000",
      "std::vector and a::b",
      "commit 9fceb02d0ae598e95dc970b74767f19372d61af8",
    ];
    for (const text of ordinary) expect(mask.text(text)).toBe(text);
  });

  it("hashes identifiers stably", () => {
    const first = mask.identifier("email:dave@example.com");
    expect(first).toMatch(/^email:\[email:[0-9a-f]{8}\]$/);
    expect(mask.identifier("email:dave@example.com")).toBe(first);
    expect(mask.identifier("email:erin@example.com")).not.toBe(first);
    expect(mask.identifier("chat:discord:123")).toBe("chat:discord:123");
  });

  it("does nothing with masking off and no patterns", () => {
    const off = createMasker({ pii: false, extra: [], hashKey: "k" });
    expect(off.text("bob@example.org")).toBe("bob@example.org");
  });

  it("stays fast on long and adversarial text", () => {
    const inputs = [
      "a".repeat(8_000),
      `${"a.".repeat(4_000)}@`,
      "1 ".repeat(4_000),
      "a:".repeat(4_000),
      "+1".repeat(4_000),
    ];
    for (const input of inputs) {
      const started = performance.now();
      mask.text(input);
      expect(performance.now() - started).toBeLessThan(250);
    }
  });
});

describe("operator patterns", () => {
  it("parses named and plain patterns and reports bad lines", () => {
    const { rules, errors } = parseRedactPatterns(
      [
        "# comment",
        "employee=EMP-\\d{6}",
        "(?i)project falcon",
        "token_assignment=token=\\w+",
        "[unclosed",
        "(a+)+",
        ".*",
        "",
      ].join("\n"),
    );
    expect(rules.map((rule) => rule.name)).toEqual(["employee", "redacted", "token_assignment"]);
    expect(errors).toHaveLength(3);
    const custom = createMasker({ pii: false, extra: rules, hashKey: "k" });
    expect(custom.text("EMP-123456 on Project Falcon")).toBe("[employee] on [redacted]");
  });
});
