import { openSecret, sealSecret } from "../secrets/index.ts";
import type { VercelAccount } from "./index.ts";

export const sealVercelAccount = (account: VercelAccount, key: string, workspaceId: string) =>
  sealSecret(JSON.stringify(account), key, { workspaceId, provider: "vercel" });

export async function openVercelAccount(
  sealed: string | undefined,
  key: string | undefined,
  workspaceId: string,
): Promise<VercelAccount | null> {
  const text =
    sealed && key && (await openSecret(sealed, key, { workspaceId, provider: "vercel" }));
  // Sealed by us for this workspace, so its shape is known.
  return text ? (JSON.parse(text) as VercelAccount) : null;
}
