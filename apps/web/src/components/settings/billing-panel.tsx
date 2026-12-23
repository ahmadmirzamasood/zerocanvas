"use client";

import type { BillingStatus } from "@zerocanvas/protocol";
import { Button } from "@zerocanvas/ui/components/button";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { ApiRequestError, billingApi } from "@/lib/api-client";

// UTC, so server and browser render the same text (no hydration mismatch).
const dateFormat = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });
const formatDate = (iso: string) => dateFormat.format(new Date(iso));

/** How long to wait for the webhook after checkout before saying it's taking a while. */
const CONFIRM_TIMEOUT_MS = 60_000;

const PRO_POINTS = [
  "Unlimited projects, 150 pages each",
  "Code export, GitHub push and unlimited Vercel sites without the badge",
  "Client comments and approval on temporary links",
  "50,000 MCP calls a week for your own agent (Claude Code, Grok Build and Codex)",
  "1 year of history, 25 GB of assets",
];

function statusLine(s: BillingStatus): string {
  if (s.plan === "free") return "You're on the Free plan.";
  if (s.subscription?.cancelAtPeriodEnd && s.subscription.currentPeriodEnd)
    return `Pro is canceled and ends on ${formatDate(s.subscription.currentPeriodEnd)}. Nothing is deleted after that: projects over the Free limits become read-only.`;
  if (s.subscription?.status === "past_due")
    return "Your last payment failed. Update your payment method in Manage billing to keep Pro.";
  if (s.subscription && s.subscription.currentPeriodEnd)
    return `Pro renews on ${formatDate(s.subscription.currentPeriodEnd)}.`;
  if (s.trial?.active)
    return `Your Pro trial ends on ${formatDate(s.trial.endsAt)}. No card is on file, so nothing will be charged.`;
  return "You're on Pro.";
}

export function BillingPanel({ initial }: { initial: BillingStatus }) {
  const params = useSearchParams();
  const returning = params.get("checkout");
  const [status, setStatus] = useState(initial);
  // The server HTML shows the buttons before React has loaded, and a click then is lost.
  // Disabled until hydrated, so a click always counts (P11-17).
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const [pending, setPending] = useState<string | null>(null);
  const disabled = !hydrated || pending !== null;
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"waiting" | "slow" | null>(
    returning && initial.plan === "free" ? "waiting" : null,
  );

  // Back from checkout: the plan changes only when the provider's webhook arrives.
  useEffect(() => {
    if (confirming !== "waiting") return;
    const started = Date.now();
    const timer = setInterval(async () => {
      try {
        const next = await billingApi.status();
        setStatus(next);
        if (next.plan === "pro") setConfirming(null);
        else if (Date.now() - started > CONFIRM_TIMEOUT_MS) setConfirming("slow");
      } catch {
        // Keep polling; a blip shouldn't end the wait.
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [confirming]);

  const act = useCallback(async (key: string, fn: () => Promise<void>) => {
    setPending(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : "Something went wrong. Try again.");
    } finally {
      setPending(null);
    }
  }, []);

  const checkout = (product: BillingStatus["products"][number]["key"]) =>
    act(product, async () => {
      window.location.assign((await billingApi.checkout(product)).url);
    });
  const portal = () =>
    act("portal", async () => {
      window.location.assign((await billingApi.portal()).url);
    });
  const trial = () =>
    act("trial", async () => {
      await billingApi.trial();
      setStatus(await billingApi.status());
    });

  return (
    <section aria-labelledby="billing-heading" className="grid gap-6">
      <div className="grid gap-1">
        <h1 id="billing-heading" className="text-2xl font-semibold tracking-tight">
          Billing
        </h1>
        <p className="text-sm text-muted-foreground">
          Plans are per workspace. Payments are handled by Polar, who also takes care of sales tax.
        </p>
      </div>

      {confirming ? (
        <div role="status" className="rounded-xl border bg-muted/40 p-4 text-sm">
          {confirming === "waiting"
            ? "Confirming your payment with Polar… This page updates by itself."
            : "Polar hasn't confirmed the payment yet. Don't pay again: if you were charged, Pro switches on as soon as the confirmation arrives. Reload this page in a few minutes."}
        </div>
      ) : null}

      <div className="grid gap-4 rounded-xl border p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold">
            Current plan: <span data-testid="current-plan">{status.planName}</span>
          </h2>
          {status.subscription?.status === "active" ||
          status.subscription?.status === "past_due" ? (
            <span className="text-xs text-muted-foreground">
              {status.subscription.productKey === "pro-yearly" ? "Yearly" : "Monthly"}
            </span>
          ) : null}
        </div>
        <p className="text-sm" data-testid="plan-status">
          {statusLine(status)}
        </p>
        {status.subscription && status.canManage ? (
          <div>
            <Button variant="outline" onClick={portal} disabled={disabled}>
              {pending === "portal" ? "Opening…" : "Manage billing"}
            </Button>
            <p className="mt-2 text-xs text-muted-foreground">
              Change plan or payment method, download invoices, or cancel.
            </p>
          </div>
        ) : null}
      </div>

      {status.plan === "free" || (status.trial?.active && !status.subscription) ? (
        <div className="grid gap-4 rounded-xl border p-5">
          <h2 className="text-lg font-semibold">Upgrade to Pro</h2>
          <ul className="grid gap-1 text-sm text-muted-foreground">
            {PRO_POINTS.map((p) => (
              <li key={p}>• {p}</li>
            ))}
          </ul>
          {!status.canManage ? (
            <p className="text-sm text-muted-foreground">
              Only the workspace owner can change the plan.
            </p>
          ) : !status.checkoutAvailable ? (
            <p className="text-sm text-muted-foreground" data-testid="checkout-unavailable">
              Payments aren't set up on this server yet.
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {status.products.map((p) => (
                <div key={p.key} className="grid gap-2 rounded-lg border p-4">
                  <div>
                    <p className="text-base font-semibold">{p.label}</p>
                    <p className="text-xs text-muted-foreground">{p.detail}</p>
                  </div>
                  <Button onClick={() => checkout(p.key)} disabled={disabled}>
                    {pending === p.key
                      ? "Opening checkout…"
                      : p.key === "pro-yearly"
                        ? "Upgrade yearly"
                        : "Upgrade monthly"}
                  </Button>
                </div>
              ))}
            </div>
          )}
          {status.trialAvailable && status.canManage ? (
            <div className="flex flex-wrap items-center gap-3 border-t pt-4">
              <Button variant="outline" onClick={trial} disabled={disabled}>
                {pending === "trial" ? "Starting…" : "Start 14-day free trial"}
              </Button>
              <span className="text-xs text-muted-foreground">
                No card needed. Once per account.
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </section>
  );
}
