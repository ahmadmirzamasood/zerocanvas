/** React Email templates and the email sender (Resend, or a console/outbox sender locally). */
export {
  type AuthEmail,
  type CommentNotification,
  type EmailMessage,
  type ReviewNotification,
  renderAuthEmail,
  renderCommentEmail,
  renderReviewEmail,
} from "./messages.tsx";
export {
  createEmailSender,
  devSender,
  EmailConfigError,
  type EmailSender,
  resendSender,
  type SenderConfig,
} from "./sender.ts";
