import type { ReactNode } from "react";

/** The date shown on /terms and /privacy. Change it whenever their text changes. */
export const LEGAL_UPDATED = "7 December 2026";

/** Where questions about the terms, privacy and data requests go. */
export const SUPPORT_EMAIL = "support@zerocanvas.app";

/** Layout shared by the public text pages (terms, privacy, docs), like /security. */
export function LegalPage({
  title,
  updated,
  children,
}: {
  title: string;
  updated?: string;
  children: ReactNode;
}) {
  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 px-6 py-16 text-sm leading-6">
      <div className="flex flex-col gap-2">
        <a className="font-medium text-muted-foreground hover:underline" href="/">
          ZeroCanvas
        </a>
        <h1 className="text-3xl font-semibold tracking-tight">{title}</h1>
        {updated ? <p className="text-muted-foreground">Last updated {updated}</p> : null}
      </div>
      {children}
      <footer className="mt-6 flex flex-wrap gap-4 border-t pt-6 text-muted-foreground">
        <a className="hover:underline" href="/terms">
          Terms
        </a>
        <a className="hover:underline" href="/privacy">
          Privacy
        </a>
        <a className="hover:underline" href="/docs/vercel">
          Publishing to Vercel
        </a>
        <a className="hover:underline" href="/security">
          Security
        </a>
        <a className="hover:underline" href="/status">
          Status
        </a>
      </footer>
    </main>
  );
}

export function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

export const linkClass = "font-medium underline underline-offset-4";
