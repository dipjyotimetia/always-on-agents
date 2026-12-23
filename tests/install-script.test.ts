/** scripts/install.sh against a fake release directory, with a fake `curl` and `id` on PATH. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assetName } from "../src/ops/update.js";

const PROGRAM = "#!/bin/sh\necho 1.2.3\n";
let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-install-"));
  mkdirSync(path.join(root, "bin"));
  mkdirSync(path.join(root, "release"));
  // Serves URLs from the release directory; `latest` redirects unless there is no release.
  writeFileSync(
    path.join(root, "bin", "curl"),
    `#!/bin/bash
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; -w|--retry) shift ;; -*) ;; *) url="$1" ;; esac; shift; done
if [[ "$url" = */latest ]]; then [ -z "$NO_RELEASE" ] || exit 22; printf 'https://example.test/releases/tag/v1.2.3'; exit 0; fi
cp "$RELEASE/\${url##*/}" "$out" 2>/dev/null || exit 22
`,
  );
  writeFileSync(path.join(root, "bin", "id"), "#!/bin/sh\necho 1000\n");
  for (const name of ["curl", "id"]) chmodSync(path.join(root, "bin", name), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function release(checksum = createHash("sha256").update(PROGRAM).digest("hex")) {
  const asset = assetName("1.2.3");
  writeFileSync(path.join(root, "release", asset), PROGRAM);
  writeFileSync(path.join(root, "release", "SHA256SUMS"), `${"0".repeat(64)}  ${asset}.sbom\n${checksum}  ${asset}\n`);
}

async function install(env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bash", path.resolve("scripts/install.sh")], {
    env: {
      PATH: `${path.join(root, "bin")}:/usr/bin:/bin`,
      HOME: root,
      RELEASE: path.join(root, "release"),
      NIGHTPORTER_NO_INIT: "1",
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output] = await Promise.all([proc.exited, proc.stderr.text()]);
  return { code, output };
}

const target = () => path.join(root, ".local", "bin", "nightporter");

describe("install.sh", () => {
  it("installs the newest release and says how to go on", async () => {
    release();
    const result = await install();
    expect(result.output).toContain("Installed");
    expect(result.output).toContain("Add it to your PATH");
    expect(result.code).toBe(0);
    expect(readFileSync(target(), "utf8")).toBe(PROGRAM);
    expect((await install()).output).toContain("service restart");
  });

  it("installs nothing when the checksum is wrong", async () => {
    release("f".repeat(64));
    const result = await install();
    expect(result.code).toBe(1);
    expect(result.output).toContain("does not match its checksum");
    expect(existsSync(target())).toBe(false);
  });

  it("explains that nothing is released yet", async () => {
    const result = await install({ NO_RELEASE: "1" });
    expect(result.code).toBe(1);
    expect(result.output).toContain("no release was found");
  });

  it("refuses root", async () => {
    writeFileSync(path.join(root, "bin", "id"), "#!/bin/sh\necho 0\n");
    expect((await install()).output).toContain("do not install as root");
  });
});
