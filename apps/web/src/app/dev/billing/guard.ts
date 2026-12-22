import "server-only";
import { notFound } from "next/navigation";
import { billingConfig } from "@/lib/server/billing";
import { getServerContext } from "@/lib/server/context";

/** The mock Polar pages exist only locally with ZEROCANVAS_BILLING_MOCK=1. */
export async function requireBillingMock() {
  const { env } = await getServerContext();
  const config = billingConfig(env as unknown as Record<string, unknown>);
  if (!config.mock) notFound();
  return config;
}

/** Only our own app's pages are valid places to go back to. */
export function sameOrigin(url: string | undefined, appUrl: string, fallback: string): string {
  try {
    const u = new URL(url ?? "", appUrl);
    return u.origin === appUrl ? u.toString() : fallback;
  } catch {
    return fallback;
  }
}
