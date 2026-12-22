import Link from "next/link";
import type { ReactNode } from "react";
import { SettingsNav } from "@/components/settings/settings-nav";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export default async function SettingsLayout({ children }: { children: ReactNode }) {
  const { workspace } = await requireWorkspace();
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-4xl flex-col gap-8 px-4 py-8">
      <header className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <Link href="/dashboard" className="font-semibold">
            ZeroCanvas
          </Link>
          <span className="rounded-md border px-2 py-0.5 text-xs text-muted-foreground">
            {workspace.name}
          </span>
        </div>
        <Link href="/dashboard" className="text-sm text-muted-foreground hover:text-foreground">
          Back to projects
        </Link>
      </header>
      <div className="grid gap-8 md:grid-cols-[10rem_1fr]">
        <SettingsNav />
        <div className="min-w-0">{children}</div>
      </div>
    </main>
  );
}
