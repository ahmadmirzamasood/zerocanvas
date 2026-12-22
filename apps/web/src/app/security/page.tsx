import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { Metadata } from "next";
import { securityContact } from "@/lib/security-txt";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Security · ZeroCanvas" };

/** The disclosure policy that `security.txt` points to (SECURITY §5). */
export default async function SecurityPage() {
  const { env } = await getCloudflareContext({ async: true });
  const contact = securityContact(
    (env as unknown as Record<string, unknown>).ZEROCANVAS_SECURITY_CONTACT,
  );
  const label = contact?.replace(/^mailto:/, "");
  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-6 px-6 py-16 text-sm leading-6">
      <div className="flex flex-col gap-2">
        <p className="font-medium text-muted-foreground">ZeroCanvas</p>
        <h1 className="text-3xl font-semibold tracking-tight">Reporting a security problem</h1>
      </div>
      <p>
        If you think you've found a vulnerability in ZeroCanvas, please tell us privately first.{" "}
        {contact ? (
          <>
            Write to{" "}
            <a className="font-medium underline underline-offset-4" href={contact}>
              {label}
            </a>
            .
          </>
        ) : (
          "The reporting address isn't published on this server yet; contact the operator directly."
        )}{" "}
        Include what you found, how to reproduce it, and what an attacker could do with it.
      </p>
      <section aria-labelledby="promise" className="flex flex-col gap-2">
        <h2 id="promise" className="text-lg font-semibold">
          What we do
        </h2>
        <ul className="list-disc pl-5">
          <li>Reply within 3 working days, and keep you posted until it's fixed.</li>
          <li>Fix serious problems as fast as we can, and tell you when it's done.</li>
          <li>Credit you when we publish the fix, if you'd like.</li>
          <li>Not take legal action over research that follows this page.</li>
        </ul>
      </section>
      <section aria-labelledby="ask" className="flex flex-col gap-2">
        <h2 id="ask" className="text-lg font-semibold">
          What we ask
        </h2>
        <ul className="list-disc pl-5">
          <li>Use only your own accounts and projects; don't read or change anyone else's data.</li>
          <li>No denial of service, spam, social engineering or physical attacks.</li>
          <li>Give us a reasonable time to fix it before you tell anyone else.</li>
        </ul>
      </section>
    </main>
  );
}
