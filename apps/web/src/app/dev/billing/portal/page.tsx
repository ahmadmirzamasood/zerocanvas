import { requireWorkspace } from "@/lib/server/session";
import { requireBillingMock, sameOrigin } from "../guard";
import { MockActions } from "../mock-actions";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | undefined>>;

/** Local stand-in for Polar's customer portal (ZEROCANVAS_BILLING_MOCK=1). */
export default async function MockPortalPage({ searchParams }: { searchParams: Search }) {
  const config = await requireBillingMock();
  await requireWorkspace();
  const back = sameOrigin(
    (await searchParams).return,
    config.appUrl,
    `${config.appUrl}/settings/billing`,
  );
  return (
    <main className="mx-auto grid max-w-md gap-4 px-4 py-16">
      <p className="text-xs font-medium uppercase tracking-wide text-amber-600">
        Local test portal
      </p>
      <h1 className="text-2xl font-semibold">Your subscription</h1>
      <MockActions
        back={back}
        actions={[
          { action: "cancel", label: "Cancel at period end" },
          { action: "revoke", label: "End now (as if the period ended)" },
        ]}
      />
      <a className="text-sm underline" href={back}>
        Back to ZeroCanvas
      </a>
    </main>
  );
}
