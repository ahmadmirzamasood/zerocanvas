import { type Db, forWorkspace, type IntegrationProvider, workspacesRepo } from "@zerocanvas/db";
import { needsReseal, openSecret, sealSecret } from "@zerocanvas/integrations";

/**
 * Key rotation (P9-6, docs/runbooks/rotate-keys.md): seals every stored token again that an older
 * master key or format sealed. `failed` counts tokens no configured key opens; the old key must
 * stay configured until `resealed` and `failed` are both 0.
 */
export async function resealIntegrations(
  db: Db,
  key: string,
): Promise<{ tokens: number; resealed: number; failed: number }> {
  const count = { tokens: 0, resealed: 0, failed: 0 };
  let after: string | null = null;
  for (;;) {
    const page = await workspacesRepo(db).page(after);
    if (!page.length) return count;
    for (const ws of page) {
      const { integrations } = forWorkspace(db, ws.id);
      for (const row of await integrations.list()) {
        count.tokens++;
        if (!needsReseal(row.encryptedToken, key)) continue;
        const bind = { workspaceId: ws.id, provider: row.provider };
        const token = await openSecret(row.encryptedToken, key, bind);
        if (token === null) {
          count.failed++;
          continue;
        }
        const sealed = await sealSecret(token, key, bind);
        const provider = row.provider as IntegrationProvider;
        if (await integrations.reseal(provider, row.encryptedToken, sealed)) count.resealed++;
      }
    }
    after = page.at(-1)?.id ?? null;
  }
}
