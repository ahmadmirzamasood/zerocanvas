/**
 * Integration secrets at rest (SECURITY "Third-party tokens"). Envelope encryption: each value is
 * sealed with its own random AES-256-GCM key, and that key is sealed with a master key derived
 * (HKDF-SHA-256) from `INTEGRATIONS_KEY`, a Workers secret. The workspace id and provider are
 * bound as additional data, so a sealed value copied to another row doesn't open.
 *
 * `INTEGRATIONS_KEY` is one secret, or a list for rotation (docs/runbooks/rotate-keys.md):
 * `2:<new secret> 1:<old secret>`. The first seals; the others still open what they sealed. A
 * secret without a version is version 1.
 *
 * Format: `v2.<master key version>.<iv>.<wrapped key>.<iv>.<ciphertext>`, base64url. Values from
 * before P9-6 (`v1.<iv>.<ciphertext>`, sealed with the master key itself) still open.
 */
const enc = new TextEncoder();

const b64u = (bytes: Uint8Array) => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
};
const fromB64u = (s: string) => {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

type MasterKey = { version: string; secret: string };

function masterKeys(value: string): [MasterKey, ...MasterKey[]] {
  const keys = value
    .trim()
    .split(/\s+/)
    .map((part): MasterKey => {
      const [, version = "1", secret = ""] = /^(?:(\d{1,6}):)?(.*)$/.exec(part) ?? [];
      if (secret.length < 32) throw new Error("INTEGRATIONS_KEY must be at least 32 characters");
      return { version, secret };
    });
  if (new Set(keys.map((k) => k.version)).size !== keys.length)
    throw new Error("INTEGRATIONS_KEY uses the same version twice");
  return keys as [MasterKey, ...MasterKey[]];
}

async function derive(secret: string, version: "v1" | "v2") {
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: enc.encode(`zerocanvas integrations ${version}`),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

const dataKey = (raw: Uint8Array<ArrayBuffer>) =>
  crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

type DataKey = Awaited<ReturnType<typeof dataKey>>;

export type SecretBinding = { workspaceId: string; provider: string };
const aad = (b: SecretBinding) => enc.encode(`${b.workspaceId}\n${b.provider}`);

async function encrypt(data: Uint8Array, key: DataKey, bind: SecretBinding) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad(bind) },
    key,
    new Uint8Array(data),
  );
  return `${b64u(iv)}.${b64u(new Uint8Array(out))}`;
}

async function decrypt(iv: string, data: string, key: DataKey, bind: SecretBinding) {
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromB64u(iv), additionalData: aad(bind) },
      key,
      fromB64u(data),
    ),
  );
}

export async function sealSecret(
  plaintext: string,
  secret: string,
  bind: SecretBinding,
): Promise<string> {
  const [master] = masterKeys(secret);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const wrapped = await encrypt(raw, await derive(master.secret, "v2"), bind);
  return `v2.${master.version}.${wrapped}.${await encrypt(enc.encode(plaintext), await dataKey(raw), bind)}`;
}

/** The plaintext, or null if the value is malformed, tampered with, or sealed for another row or key. */
export async function openSecret(
  sealed: string,
  secret: string,
  bind: SecretBinding,
): Promise<string | null> {
  const keys = masterKeys(secret);
  const parts = sealed.split(".");
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  try {
    if (parts[0] === "v2" && parts.length === 6) {
      const [, version, keyIv = "", wrapped = "", iv = "", data = ""] = parts;
      const master = keys.find((k) => k.version === version);
      if (!master) return null;
      const raw = await decrypt(keyIv, wrapped, await derive(master.secret, "v2"), bind);
      return text(await decrypt(iv, data, await dataKey(raw), bind));
    }
    const master = keys.find((k) => k.version === "1");
    if (parts[0] === "v1" && parts.length === 3 && master)
      return text(
        await decrypt(parts[1] ?? "", parts[2] ?? "", await derive(master.secret, "v1"), bind),
      );
  } catch {
    // Wrong key, wrong row or tampered data.
  }
  return null;
}

/** Whether a value should be sealed again: an older format, or an older master key. */
export function needsReseal(sealed: string, secret: string): boolean {
  return !sealed.startsWith(`v2.${masterKeys(secret)[0].version}.`);
}
