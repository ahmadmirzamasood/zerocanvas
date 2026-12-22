/**
 * Temporary links (P9-2): what the sites worker knows about a link. The app and the jobs worker
 * write it to KV; the sites worker, which runs on another domain and has no database, reads it.
 */
import { z } from "zod";
import { commentBodySchema } from "./comments.ts";

export const siteRecord = z.object({
  workspaceId: z.string(),
  buildId: z.string(),
  passwordHash: z.string().nullable(),
  /** Set when visitors may comment and approve (P9-3, Pro). */
  reviewKey: z.string().nullable().default(null),
  /** "Made with ZeroCanvas" (Free). */
  badge: z.boolean(),
  expiresAt: z.number(),
});
export type SiteRecord = z.infer<typeof siteRecord>;

type SiteKv = { put(key: string, value: string, o: { expiration: number }): Promise<void> };

/** Writes what visitors get. Nothing to write before the first build is live. */
export async function writeSite(
  kv: SiteKv,
  link: Omit<SiteRecord, "buildId" | "expiresAt"> & {
    host: string;
    buildId: string | null;
    expiresAt: Date;
  },
): Promise<void> {
  const { host, buildId, workspaceId, passwordHash, reviewKey, badge } = link;
  const expiration = Math.floor(link.expiresAt.getTime() / 1000);
  // KV refuses to store anything that ends within a minute.
  if (!buildId || expiration < Date.now() / 1000 + 60) return;
  const expiresAt = link.expiresAt.getTime();
  const record: SiteRecord = { workspaceId, buildId, passwordHash, reviewKey, badge, expiresAt };
  await kv.put(siteKey(host), JSON.stringify(record), { expiration });
}

export const tempLinkInput = z.strictObject({
  revisionId: z.uuid(),
  days: z.int().min(1).max(366),
  /** Absent keeps the current password; null removes it. */
  password: z.string().min(4, "Use at least 4 characters.").max(200).nullable().optional(),
  /** Visitors can comment and approve (Pro). */
  review: z.boolean().default(false),
});
export type TempLinkInput = z.infer<typeof tempLinkInput>;

export type TempLinkStatus = {
  link: {
    url: string;
    expiresAt: string;
    hasPassword: boolean;
    review: boolean;
    approved: { by: string; at: string } | null;
    /** A version is online, even while a newer one is building or after it failed. */
    live: boolean;
    /** The latest build. */
    build: { status: "building" } | { status: "ready" } | { status: "failed"; message: string };
  } | null;
  plan: { maxDays: number; password: boolean; review: boolean };
};

/** What a visitor sends from the site (P9-3). */
export const reviewInput = z.strictObject({
  key: z.string().max(100),
  name: z.string().trim().min(1, "Add your name.").max(80),
  email: z.email("Add a valid email address.").max(200),
  /** The page they are on. */
  path: z.string().max(500),
  /** A comment, or null to approve the site. */
  comment: commentBodySchema.nullable(),
});
export type ReviewInput = z.infer<typeof reviewInput>;

/** `<slug>-<10 random characters>`; no other name on the domain has this shape. */
export const SITE_HOST = /^[a-z0-9][a-z0-9-]{0,40}-[a-z0-9]{10}$/;
export const siteKey = (host: string) => `site:${host}`;
/** Set by us when a link is abused (runbook `takedown.md`). Wins over everything, updates included. */
export const takedownKey = (host: string) => `takedown:${host}`;

/** A new address for a project. The random part keeps links from being guessed. */
export function newSiteHost(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\p{M}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
  // 32 characters, so every byte maps evenly.
  const random = [...crypto.getRandomValues(new Uint8Array(10))]
    .map((b) => "abcdefghijkmnpqrstuvwxyz23456789"[b % 32])
    .join("");
  return `${slug || "site"}-${random}`;
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer | Uint8Array) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function derive(password: string, salt: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  // 100,000 is the most Workers allow.
  const params = {
    name: "PBKDF2",
    hash: "SHA-256",
    salt: encoder.encode(salt),
    iterations: 100_000,
  };
  return hex(await crypto.subtle.deriveBits(params, key, 256));
}

export function same(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hashSitePassword(password: string): Promise<string> {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return `${salt}:${await derive(password, salt)}`;
}

export async function checkSitePassword(password: string, hash: string): Promise<boolean> {
  const [salt = "", expected = ""] = hash.split(":");
  return expected.length > 0 && same(await derive(password, salt), expected);
}

/** The cookie of a visitor who gave the password; a new password ends it. */
export async function siteAccess(host: string, passwordHash: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(passwordHash),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(host)));
}

export async function hasSiteAccess(
  cookie: string | null,
  host: string,
  passwordHash: string,
): Promise<boolean> {
  const value = /(?:^|;\s*)zc_access=([0-9a-f]+)/.exec(cookie ?? "")?.[1];
  return value !== undefined && same(value, await siteAccess(host, passwordHash));
}
