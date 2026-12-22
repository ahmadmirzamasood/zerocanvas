import { MOCK_PRODUCTS } from "@/lib/server/billing";
import { requireWorkspace } from "@/lib/server/session";
import { requireBillingMock, sameOrigin } from "../guard";
import { MockActions } from "../mock-actions";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | undefined>>;

/** Local stand-in for Polar's hosted checkout (ZEROCANVAS_BILLING_MOCK=1). */
export default async function MockCheckoutPage({ searchParams }: { searchParams: Search }) {
  const config = await requireBillingMock();
  await requireWorkspace();
  const q = await searchParams;
  const product =
    (Object.keys(MOCK_PRODUCTS) as (keyof typeof MOCK_PRODUCTS)[]).find(
      (k) => MOCK_PRODUCTS[k] === q.product,
    ) ?? "pro-monthly";
  const fallback = `${config.appUrl}/settings/billing`;
  // Polar fills {CHECKOUT_ID} into the success URL; URL may or may not have escaped the braces.
  const success = sameOrigin(q.success, config.appUrl, fallback)
    .replace("{CHECKOUT_ID}", q.id ?? "mock")
    .replace(encodeURIComponent("{CHECKOUT_ID}"), q.id ?? "mock");
  return (
    <main className="mx-auto grid max-w-md gap-4 px-4 py-16">
      <p className="text-xs font-medium uppercase tracking-wide text-amber-600">
        Local test checkout, no real payment
      </p>
      <h1 className="text-2xl font-semibold">ZeroCanvas Pro</h1>
      <p className="text-sm text-muted-foreground">
        {product === "pro-yearly" ? "$228 billed yearly" : "$24 billed monthly"}
      </p>
      <MockActions
        back={success}
        actions={[{ action: "pay", label: "Pay with test card", product }]}
      />
      <a className="text-sm underline" href={sameOrigin(q.return, config.appUrl, fallback)}>
        Cancel and go back
      </a>
    </main>
  );
}
