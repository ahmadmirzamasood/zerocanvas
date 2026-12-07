import { and, eq } from "drizzle-orm";
import type { Db } from "../client.ts";
import { integrations } from "../schema/index.ts";

export type IntegrationProvider = "github" | "vercel";
export type IntegrationRow = typeof integrations.$inferSelect;

/** Sealed third-party credentials of one workspace. Every statement filters on `workspaceId`. */
export function integrationsRepo(db: Db, workspaceId: string) {
  const where = (provider: IntegrationProvider) =>
    and(eq(integrations.workspaceId, workspaceId), eq(integrations.provider, provider));
  return {
    async get(provider: IntegrationProvider): Promise<IntegrationRow | null> {
      const rows = await db.select().from(integrations).where(where(provider)).limit(1);
      return rows[0] ?? null;
    },

    async put(
      provider: IntegrationProvider,
      input: { encryptedToken: string; scopes?: string; meta?: Record<string, unknown> },
      now = new Date(),
    ): Promise<void> {
      const row = {
        workspaceId,
        provider,
        encryptedToken: input.encryptedToken,
        scopes: input.scopes ?? "",
        meta: input.meta ?? null,
        updatedAt: now,
      };
      await db
        .insert(integrations)
        .values(row)
        .onConflictDoUpdate({
          target: [integrations.workspaceId, integrations.provider],
          set: {
            encryptedToken: row.encryptedToken,
            scopes: row.scopes,
            meta: row.meta,
            updatedAt: now,
          },
        });
    },

    async list(): Promise<IntegrationRow[]> {
      return db.select().from(integrations).where(eq(integrations.workspaceId, workspaceId));
    },

    /** Swaps the sealed value, unless the user changed it meanwhile (key rotation). */
    async reseal(provider: IntegrationProvider, from: string, to: string): Promise<boolean> {
      const rows = await db
        .update(integrations)
        .set({ encryptedToken: to })
        .where(and(where(provider), eq(integrations.encryptedToken, from)))
        .returning({ p: integrations.provider });
      return rows.length > 0;
    },

    async remove(provider: IntegrationProvider): Promise<boolean> {
      const rows = await db
        .delete(integrations)
        .where(where(provider))
        .returning({ p: integrations.provider });
      return rows.length > 0;
    },
  };
}
