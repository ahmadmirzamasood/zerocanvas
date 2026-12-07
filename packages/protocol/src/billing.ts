/** Billing over HTTP (P10-1): what Settings → Billing shows and sends. */
import { z } from "zod";

export const BILLING_PRODUCT_KEYS = ["pro-monthly", "pro-yearly"] as const;

export const checkoutRequest = z.strictObject({ product: z.enum(BILLING_PRODUCT_KEYS) });

export type BillingStatus = {
  plan: "free" | "pro";
  planName: string;
  /** When Pro ends unless a renewal arrives; null on Free. */
  planExpiresAt: string | null;
  subscription: {
    productKey: (typeof BILLING_PRODUCT_KEYS)[number];
    status: string;
    cancelAtPeriodEnd: boolean;
    currentPeriodEnd: string | null;
  } | null;
  trial: { endsAt: string; active: boolean } | null;
  trialAvailable: boolean;
  /** Only the workspace owner may buy, cancel or start a trial. */
  canManage: boolean;
  /** False until the owner sets up the payments provider (docs/runbooks/billing-setup.md). */
  checkoutAvailable: boolean;
  products: { key: (typeof BILLING_PRODUCT_KEYS)[number]; label: string; detail: string }[];
};

export type UsageMeter = {
  id: "mcp-calls" | "projects" | "storage" | "files";
  label: string;
  used: number;
  /** The plan's limit; null when unlimited. */
  limit: number | null;
  level: "ok" | "warn" | "full";
  /** Weekly meters reset every Monday 00:00 UTC; projects, storage and files don't. */
  weekly: boolean;
  unit: "count" | "bytes";
};

/** Settings → Usage, and the warning banner (P10-2). */
export type UsageStatus = {
  plan: "free" | "pro";
  planName: string;
  /** The usage week, keyed by its Monday (`2026-12-07`). */
  period: string;
  resetsAt: string;
  meters: UsageMeter[];
};
