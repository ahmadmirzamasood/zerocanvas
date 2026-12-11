import { turnstileSiteKey } from "@zerocanvas/auth";
import type { Metadata } from "next";
import { ForgotPasswordForm } from "@/components/auth/auth-forms";
import { getServerContext } from "@/lib/server/context";

export const metadata: Metadata = { title: "Reset password · ZeroCanvas" };

export default async function ForgotPasswordPage() {
  const { authEnv } = await getServerContext();
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Reset your password</h1>
      <ForgotPasswordForm siteKey={turnstileSiteKey(authEnv)} />
    </>
  );
}
