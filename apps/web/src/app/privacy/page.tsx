import type { Metadata } from "next";
import {
  LEGAL_UPDATED,
  LegalPage,
  linkClass,
  Section,
  SUPPORT_EMAIL,
} from "@/components/legal-page";

export const metadata: Metadata = { title: "Privacy Policy · ZeroCanvas" };

/** Kept in line with SECURITY "Privacy" and the services ZeroCanvas actually calls. */
export default function PrivacyPage() {
  return (
    <LegalPage title="Privacy Policy" updated={LEGAL_UPDATED}>
      <p>
        This page explains what ZeroCanvas stores about you, why, who else handles it, and how to
        get it or delete it. We don't sell your data and we don't train AI models on it.
      </p>

      <Section id="collect" title="What we store">
        <ul className="list-disc pl-5">
          <li>
            <strong>Account:</strong> your name, email address, and a password hash if you use a
            password. If you sign in with Google or GitHub, we keep the account id and the email
            they confirm.
          </li>
          <li>
            <strong>Your work:</strong> projects, pages, uploaded files, versions, comments, and the
            code generated from them.
          </li>
          <li>
            <strong>Connections:</strong> for GitHub, Vercel and MCP clients, the tokens needed to
            act for you, encrypted, plus which repositories and projects they cover.
          </li>
          <li>
            <strong>Billing:</strong> your plan and subscription status. Card details go to Polar
            and never reach us.
          </li>
          <li>
            <strong>Security and usage:</strong> sign-in sessions, IP addresses for rate limiting
            and abuse prevention, an audit log of sensitive actions, and usage counts for plan
            limits. Logs don't contain your designs, tokens or passwords.
          </li>
          <li>
            <strong>Client reviews:</strong> when someone comments on a temporary link, the name,
            email and comment they enter.
          </li>
        </ul>
      </Section>

      <Section id="use" title="Why we use it">
        <p>
          To run ZeroCanvas for you: sign-in, saving and building your projects, publishing when you
          ask, enforcing plan limits, billing, security, and emails you need (verification, sign-in
          links, receipts, review notices). We don't use advertising trackers, and the app sets only
          the cookies needed for sign-in and security.
        </p>
      </Section>

      <Section id="processors" title="Who else handles it">
        <ul className="list-disc pl-5">
          <li>
            <strong>Cloudflare</strong>: hosting, database, file storage, builds and bot checks
            (Turnstile). Your data is stored there.
          </li>
          <li>
            <strong>Resend</strong>: sending email.
          </li>
          <li>
            <strong>Polar</strong>: checkout, subscriptions and tax, as merchant of record.
          </li>
          <li>
            <strong>Google and GitHub</strong>: only if you sign in with them.
          </li>
          <li>
            <strong>GitHub and Vercel</strong>: only when you connect them and publish; your code
            then lives in your account there.
          </li>
          <li>
            <strong>Unsplash, Iconify and Google Fonts</strong>: searches and downloads from the
            pickers go through our servers, without your account details.
          </li>
          <li>
            <strong>Your own AI agent</strong>: if you connect one over MCP, it receives the
            projects you grant. ZeroCanvas itself sends nothing to an AI provider.
          </li>
        </ul>
      </Section>

      <Section id="keep" title="How long we keep it">
        <ul className="list-disc pl-5">
          <li>Your account and work: until you delete them.</li>
          <li>
            Deleted projects: restorable for 30 days, then removed. Backups are gone within 30 days
            after that.
          </li>
          <li>
            Deleted account: everything is removed within 30 days, including backups. Polar keeps
            payment records as tax law requires.
          </li>
        </ul>
      </Section>

      <Section id="rights" title="Your choices and rights">
        <ul className="list-disc pl-5">
          <li>Download your data, or delete your account, in Settings → Account.</li>
          <li>Disconnect GitHub, Vercel or MCP clients at any time in Settings → Connections.</li>
          <li>
            Ask us to access, correct or delete your data, or object to how we use it, by writing to{" "}
            <a className={linkClass} href={`mailto:${SUPPORT_EMAIL}`}>
              {SUPPORT_EMAIL}
            </a>
            . We reply within 30 days. You can also complain to your data protection authority.
          </li>
        </ul>
      </Section>

      <Section id="security" title="Security">
        <p>
          Tokens are encrypted, sessions use secure cookies, and user sites run on a separate domain
          from the app. See{" "}
          <a className={linkClass} href="/security">
            Security
          </a>{" "}
          for how to report a problem. We'll post changes to this policy here and email you about
          important ones.
        </p>
      </Section>
    </LegalPage>
  );
}
