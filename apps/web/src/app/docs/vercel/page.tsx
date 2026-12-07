import type { Metadata } from "next";
import { LegalPage, linkClass, Section } from "@/components/legal-page";

export const metadata: Metadata = { title: "Publishing to Vercel · ZeroCanvas" };

/** The documentation URL for the Vercel integration listing. */
export default function VercelDocsPage() {
  return (
    <LegalPage title="Publishing to Vercel">
      <p>
        ZeroCanvas turns your design into a real Next.js or Astro project. The Vercel integration
        puts that project online in your own Vercel account, so the site, its domain and its hosting
        bill are yours. Publishing to Vercel is part of ZeroCanvas Pro.
      </p>

      <Section id="connect" title="Connect">
        <ol className="list-decimal pl-5">
          <li>In the editor, open Publish → Vercel and choose Connect.</li>
          <li>Pick the Vercel account or team to install ZeroCanvas on, and approve.</li>
          <li>Vercel sends you back to your project, ready to publish.</li>
        </ol>
        <p>
          ZeroCanvas asks for access to projects, deployments and its own integration settings,
          nothing else.
        </p>
      </Section>

      <Section id="publish" title="Publish">
        <p>Choose how each project goes live:</p>
        <ul className="list-disc pl-5">
          <li>
            <strong>Directly:</strong> ZeroCanvas builds the project and uploads it to a Vercel
            project it creates for you. Nothing else to set up.
          </li>
          <li>
            <strong>Through GitHub:</strong> ZeroCanvas commits the code to your repository and
            links it to a Vercel project, so every publish is a commit and Vercel deploys it.
            Install Vercel's GitHub app on that repository first.
          </li>
        </ul>
        <p>
          The Publish dialog shows the build status and the live address. ZeroCanvas publishes only
          when you click Publish; AI agents connected over MCP can't publish.
        </p>
      </Section>

      <Section id="manage" title="Domains, settings and billing">
        <p>
          Everything else happens in Vercel: custom domains, environment settings, analytics and
          your plan there. Vercel bills you directly for hosting; ZeroCanvas doesn't charge for it.
        </p>
      </Section>

      <Section id="disconnect" title="Disconnect">
        <p>
          Remove ZeroCanvas in Vercel under Settings → Integrations, or disconnect in the Publish
          dialog. Your Vercel projects and sites stay online; ZeroCanvas just can't publish to them
          until you connect again.
        </p>
      </Section>

      <Section id="help" title="Help">
        <p>
          If a publish fails, the Publish dialog says why and what to do. For anything else, write
          to{" "}
          <a className={linkClass} href="mailto:support@zerocanvas.app">
            support@zerocanvas.app
          </a>
          . See also the{" "}
          <a className={linkClass} href="/terms">
            Terms
          </a>{" "}
          and{" "}
          <a className={linkClass} href="/privacy">
            Privacy Policy
          </a>
          .
        </p>
      </Section>
    </LegalPage>
  );
}
