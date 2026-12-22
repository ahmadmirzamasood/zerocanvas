import type { Metadata } from "next";
import {
  LEGAL_UPDATED,
  LegalPage,
  linkClass,
  Section,
  SUPPORT_EMAIL,
} from "@/components/legal-page";

export const metadata: Metadata = { title: "Terms of Service · ZeroCanvas" };

/** The terms users accept at sign-up; also the EULA for the Vercel integration. */
export default function TermsPage() {
  return (
    <LegalPage title="Terms of Service" updated={LEGAL_UPDATED}>
      <p>
        These terms cover your use of ZeroCanvas, the visual website builder at zerocanvas.app,
        including its integrations with GitHub and Vercel and its MCP server. By creating an account
        or using ZeroCanvas you agree to them. If you use ZeroCanvas for a company, you agree on its
        behalf.
      </p>

      <Section id="account" title="Your account">
        <ul className="list-disc pl-5">
          <li>You need a verified email address. Keep your sign-in details to yourself.</li>
          <li>You're responsible for what happens in your account and workspace.</li>
          <li>You must be old enough to agree to these terms where you live, and at least 16.</li>
        </ul>
      </Section>

      <Section id="content" title="Your designs and code">
        <p>
          You own what you make: your designs, uploaded files, and the Next.js or Astro code
          ZeroCanvas generates from them. We claim no rights in it, except the permission we need to
          store, show, build and publish it for you while you use ZeroCanvas.
        </p>
        <p>
          You need the rights to everything you upload. Photos you insert from Unsplash come under
          the Unsplash License, and generated projects credit their authors.
        </p>
      </Section>

      <Section id="use" title="What you can't do">
        <ul className="list-disc pl-5">
          <li>
            Publish anything illegal, phishing or malware, or content that infringes others' rights.
          </li>
          <li>Pretend to be another person or company on a site you publish.</li>
          <li>
            Get around plan limits, rate limits or security measures, or overload the service.
          </li>
          <li>Use ZeroCanvas to send spam or attack other systems.</li>
        </ul>
        <p>
          We can take down a temporary link or published site that breaks these rules, and suspend
          accounts that do it repeatedly. Report abuse to{" "}
          <a className={linkClass} href="mailto:abuse@zerocanvas.app">
            abuse@zerocanvas.app
          </a>
          .
        </p>
      </Section>

      <Section id="integrations" title="GitHub, Vercel and AI agents">
        <ul className="list-disc pl-5">
          <li>
            When you connect GitHub or Vercel, ZeroCanvas acts in your account only when you click
            Publish. The repositories, projects and hosting bills there are yours, under GitHub's
            and Vercel's own terms.
          </li>
          <li>
            When you connect an AI agent over MCP, it can read and edit only the projects you grant,
            until you revoke it in Settings. You're responsible for what your agent does.
          </li>
        </ul>
      </Section>

      <Section id="plans" title="Plans and payment">
        <ul className="list-disc pl-5">
          <li>Free has limits shown in Settings → Usage. Pro is billed monthly or yearly.</li>
          <li>
            Payments are handled by Polar, our merchant of record, which also collects sales tax and
            VAT. Its terms apply to the purchase.
          </li>
          <li>
            Pro renews until you cancel in Settings → Billing. Cancelling keeps Pro until the end of
            the paid period. Refunds follow Polar's policy and the law where you live.
          </li>
          <li>
            The 14-day Pro trial is once per account and needs no card. If you move back to Free,
            nothing is deleted: projects over the Free limit become read-only.
          </li>
          <li>We'll tell you by email at least 30 days before a price change affects you.</li>
        </ul>
      </Section>

      <Section id="ending" title="Ending your account">
        <p>
          You can export your data and delete your account at any time in Settings → Account. We
          delete your data within 30 days, as the{" "}
          <a className={linkClass} href="/privacy">
            Privacy Policy
          </a>{" "}
          explains. Sites you published to your own GitHub or Vercel account stay there.
        </p>
      </Section>

      <Section id="warranty" title="No warranty, limited liability">
        <p>
          ZeroCanvas is provided as it is. We work to keep it running and your data safe, but we
          can't promise it will be uninterrupted or error-free, so keep your own copies of important
          work. To the extent the law allows, we aren't liable for indirect or consequential losses,
          and our total liability is limited to what you paid us in the 12 months before the claim.
        </p>
      </Section>

      <Section id="changes" title="Changes and contact">
        <p>
          We'll post changes here and email you about important ones before they apply. Questions go
          to{" "}
          <a className={linkClass} href={`mailto:${SUPPORT_EMAIL}`}>
            {SUPPORT_EMAIL}
          </a>
          .
        </p>
      </Section>
    </LegalPage>
  );
}
