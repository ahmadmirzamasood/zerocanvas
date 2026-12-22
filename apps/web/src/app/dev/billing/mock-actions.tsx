"use client";

import { Button } from "@zerocanvas/ui/components/button";
import { useEffect, useState } from "react";

type Action = { action: "pay" | "cancel" | "revoke"; label: string; product?: string };

/** Buttons of the local mock Polar pages: they post to /api/dev/billing, then go back. */
export function MockActions({ actions, back }: { actions: Action[]; back: string }) {
  // The server HTML shows these buttons before React has loaded, and a click then is lost.
  // Disabled until hydrated, so a click (a person's, or Playwright's, which waits for enabled)
  // always counts.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => {
    setHydrated(true);
  }, []);
  const [pending, setPending] = useState(false);
  const run = async (a: Action) => {
    setPending(true);
    await fetch("/api/dev/billing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: a.action, ...(a.product ? { product: a.product } : {}) }),
    });
    window.location.assign(back);
  };
  return (
    <div className="flex flex-wrap gap-2">
      {actions.map((a) => (
        <Button key={a.action} onClick={() => run(a)} disabled={!hydrated || pending}>
          {a.label}
        </Button>
      ))}
    </div>
  );
}
