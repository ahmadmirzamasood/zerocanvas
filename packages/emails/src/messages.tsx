import { render, toPlainText } from "@react-email/render";
import { ActionEmail } from "./templates/action-email.tsx";
import { CommentEmail } from "./templates/comment-email.tsx";

export type EmailMessage = { to: string; subject: string; html: string; text: string };

export type AuthEmail =
  | { kind: "verify-email"; to: string; url: string }
  | { kind: "magic-link"; to: string; url: string }
  | { kind: "reset-password"; to: string; url: string }
  /** Someone signed up with an address that already has an account; `url` is the sign-in page. */
  | { kind: "account-exists"; to: string; url: string };

type Copy = {
  subject: string;
  heading: string;
  intro: string;
  action: string;
  expiry?: string;
  footer?: string;
};

const COPY: Record<AuthEmail["kind"], Copy> = {
  "verify-email": {
    subject: "Verify your email for ZeroCanvas",
    heading: "Verify your email",
    intro: "Confirm this address to finish creating your ZeroCanvas account.",
    action: "Verify email",
    expiry: "1 hour",
  },
  "magic-link": {
    subject: "Your ZeroCanvas sign-in link",
    heading: "Sign in to ZeroCanvas",
    intro: "Use this link to sign in. It works once.",
    action: "Sign in",
    expiry: "5 minutes",
  },
  "reset-password": {
    subject: "Reset your ZeroCanvas password",
    heading: "Reset your password",
    intro: "Someone asked to reset the password for this account. Choose a new one here.",
    action: "Choose a new password",
    expiry: "1 hour",
  },
  "account-exists": {
    subject: "You already have a ZeroCanvas account",
    heading: "You already have an account",
    intro:
      "Someone tried to create a ZeroCanvas account with this email address, but it already has one. Sign in the way you did before: with Google, GitHub, an email link or your password. If you forgot your password, reset it from the sign-in page.",
    action: "Go to sign-in",
    footer:
      "If you didn't try to create an account, you can ignore this email. Nothing about your account has changed.",
  },
};

export async function renderAuthEmail(email: AuthEmail): Promise<EmailMessage> {
  const copy = COPY[email.kind];
  const html = await render(
    <ActionEmail
      preview={copy.intro}
      heading={copy.heading}
      intro={copy.intro}
      action={copy.action}
      url={email.url}
      expiry={copy.expiry}
      footer={copy.footer}
    />,
  );
  return { to: email.to, subject: copy.subject, html, text: toPlainText(html) };
}

export type CommentNotification = {
  to: string;
  /** Why this person is told: they were mentioned, or they are in the thread. */
  reason: "mention" | "reply";
  authorName: string;
  projectName: string;
  body: string;
  url: string;
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Comment text is user content: React escapes it in html, and it is clipped. */
export async function renderCommentEmail(n: CommentNotification): Promise<EmailMessage> {
  const author = clip(n.authorName, 80);
  const project = clip(n.projectName, 80);
  const heading =
    n.reason === "mention" ? `${author} mentioned you` : `${author} replied in a thread`;
  const intro = `On ${project}:`;
  const html = await render(
    <CommentEmail
      preview={`${heading} on ${project}`}
      heading={heading}
      intro={intro}
      quote={clip(n.body, 500)}
      url={n.url}
    />,
  );
  return {
    to: n.to,
    subject: `${heading} on ${project}`,
    html,
    text: toPlainText(html),
  };
}

export type ReviewNotification = {
  to: string;
  /** The visitor, as they typed it. */
  name: string;
  email: string;
  projectName: string;
  /** Null when they approved the site. */
  comment: string | null;
  url: string;
};

/** Feedback from someone with a temporary link (P9-3). Everything but `url` is user content. */
export async function renderReviewEmail(n: ReviewNotification): Promise<EmailMessage> {
  const project = clip(n.projectName, 80);
  const heading = `${clip(n.name, 80)} ${n.comment === null ? "approved" : "commented on"} ${project}`;
  const html = await render(
    <CommentEmail
      preview={heading}
      heading={heading}
      intro={`${clip(n.name, 80)} (${n.email}) used your temporary link. Anyone with the link can write under any name.`}
      quote={n.comment === null ? null : clip(n.comment, 500)}
      url={n.url}
      action={n.comment === null ? "Open the project" : "Open the comment"}
      footer="You get these emails because you published this site with comments from visitors turned on."
    />,
  );
  return { to: n.to, subject: heading, html, text: toPlainText(html) };
}
