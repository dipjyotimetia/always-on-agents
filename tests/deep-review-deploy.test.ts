/** What ships must match what the runtime needs: secrets, programs and the time to stop. */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

describe("deployment files", () => {
  it("keep the other containers' secrets from the agent", () => {
    const compose = read("compose.yaml");
    const own = new Set(["APPROVAL_SECRET", "WEBHOOK_SECRET", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"]);
    const names = [
      ...(compose + read("compose.langfuse.yaml")).matchAll(/\$\{([A-Z_]+(?:KEY|SECRET|PASSWORD|SALT))\b/g),
    ]
      .map((match) => match[1]!)
      .filter((name) => !own.has(name));
    expect(names).toContain("TS_AUTHKEY");
    const agent = compose.slice(0, compose.indexOf("\n  tailscale:\n"));
    expect([...new Set(names)].filter((name) => !agent.includes(`\n      ${name}: ""\n`))).toEqual([]);
  });

  it("install the programs the tools run, in the image and for the tests", () => {
    const image = /apt-get install [^\n]*/.exec(read("Dockerfile"))?.[0] ?? "";
    for (const name of ["bubblewrap", "git", "ripgrep", "socat"]) expect(image).toContain(name);
    expect(read(".github/workflows/ci.yml")).toMatch(/apt-get install [^\n]*bubblewrap ripgrep/);
  });

  it("give the runtime longer to stop than it gives itself", () => {
    const limit = Number(
      /STOP_LIMIT_MS = ([\d_]+)/.exec(read("src/util/service-process.ts"))?.[1]?.replaceAll("_", ""),
    );
    const grace = Number(/stop_grace_period: (\d+)s/.exec(read("compose.yaml"))?.[1]) * 1000;
    expect(grace).toBeGreaterThan(limit);
  });
});
