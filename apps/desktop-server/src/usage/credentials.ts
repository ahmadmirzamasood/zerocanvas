/**
 * Credential isolation and non-secret cache-key fingerprinting for multi-account
 * provider usage fetchers (P11-6, `docs/engineering/DESKTOP_AGENTS.md §6.1`).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Ambient provider credential environment variables stripped when `isolateCredentials` is enabled
 * so an isolated account instance never accidentally inherits another account's tokens or home dir.
 */
export const AMBIENT_PROVIDER_CREDENTIAL_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "OPENAI_ORG_ID",
  "CODEX_API_KEY",
  "CODEX_HOME",
] as const;

const MAX_CREDENTIAL_FILE_BYTES = 64 * 1024;

export function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>> | undefined,
  isolateCredentials: boolean,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...baseEnv };
  if (isolateCredentials) {
    for (const key of AMBIENT_PROVIDER_CREDENTIAL_VARS) {
      delete next[key];
    }
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      next[key] = value;
    }
  }
  return next;
}

/**
 * Produces an opaque, non-secret SHA-256 fingerprint of active credential inputs and files.
 * Never returns raw token material.
 */
export function fingerprintCredentialSource(
  parts: readonly (string | undefined)[],
  filePaths: readonly string[] = [],
): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part ?? "<unset>");
    hash.update("\0");
  }
  for (const filePath of filePaths) {
    hash.update(filePath);
    hash.update("\0");
    try {
      const content = readFileSync(filePath);
      const bounded =
        content.length > MAX_CREDENTIAL_FILE_BYTES
          ? content.subarray(0, MAX_CREDENTIAL_FILE_BYTES)
          : content;
      hash.update(bounded);
    } catch {
      hash.update("<missing>");
    }
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex").slice(0, 24)}`;
}

const SECRET_LIKE_PATTERN =
  /(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|Bearer\s+\S+)/gi;

export function sanitizeUsageDetail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(SECRET_LIKE_PATTERN, "[redacted]").trim().replace(/\s+/g, " ");
  if (cleaned.length === 0) return undefined;
  return cleaned.slice(0, 500);
}
