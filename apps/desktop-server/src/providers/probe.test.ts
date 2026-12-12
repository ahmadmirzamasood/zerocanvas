import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeProvider, resolveBinary, sanitizeAccountLabel } from "./probe.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeCli(dir: string, name: string, scriptBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, scriptBody, "utf8");

  if (process.platform === "win32") {
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }

  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("provider binary discovery and auth probes", () => {
  it("reports missing binaries cleanly and respects custom binaryPath errors", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "zc-probe-empty-"));
    tempDirs.push(emptyDir);

    const missing = await probeProvider("claudeAgent", {
      env: { ...process.env, PATH: emptyDir, Path: emptyDir },
    });
    expect(missing.installed).toBe(false);
    expect(missing.authenticated).toBe(false);
    expect(missing.error).toContain("not found");

    const badCustom = resolveBinary(["claude"], {
      customBinaryPath: join(emptyDir, "does-not-exist"),
    });
    expect(badCustom.ok).toBe(false);
  });

  it("detects installed + authenticated Claude Code and installed + unauthenticated Codex", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zc-probe-fakes-"));
    tempDirs.push(dir);

    createFakeCli(
      dir,
      "claude",
      `
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("claude-code 2.3.1");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") {
  console.log(JSON.stringify({ loggedIn: true, email: "designer@zerocanvas.app", token: "sk-ant-secret1234567890" }));
  process.exit(0);
}
process.exit(1);
`,
    );

    const codexBin = createFakeCli(
      dir,
      "codex",
      `
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli 0.42.0");
  process.exit(0);
}
if (args[0] === "login" && args[1] === "status") {
  console.log("Not logged in");
  process.exit(1);
}
process.exit(1);
`,
    );

    const env = { ...process.env, PATH: dir, Path: dir };
    const claudeStatus = await probeProvider("claudeAgent", { env });
    expect(claudeStatus.installed).toBe(true);
    expect(claudeStatus.authenticated).toBe(true);
    expect(claudeStatus.version).toBe("2.3.1");
    expect(claudeStatus.accountLabel).toBe("designer@zerocanvas.app");
    expect(JSON.stringify(claudeStatus)).not.toContain("sk-ant-secret");

    const codexStatus = await probeProvider("codex", {
      customBinaryPath: codexBin,
      env: { ...process.env, PATH: "", Path: "" },
    });
    expect(codexStatus.installed).toBe(true);
    expect(codexStatus.authenticated).toBe(false);
    expect(codexStatus.version).toBe("0.42.0");
    expect(codexStatus.binaryPath).toBe(codexBin);
    expect(codexStatus.error).toContain("not signed in");
  });

  it("never exposes secret-shaped strings as accountLabel", () => {
    expect(sanitizeAccountLabel("alice@example.com")).toBe("alice@example.com");
    expect(sanitizeAccountLabel("sk-ant-api03-1234567890abcdef")).toBeUndefined();
    expect(
      sanitizeAccountLabel("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig"),
    ).toBeUndefined();
  });
});
