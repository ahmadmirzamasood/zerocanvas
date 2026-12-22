import {
  AGENT_PROVIDERS,
  type AgentModelSelection,
  type AgentProvider,
  agentModelSelectionSchema,
  type ModelCatalogEntry,
  type ProviderDetectionStatus,
} from "@zerocanvas/protocol";

/**
 * Keeps the current agent when it can run, otherwise moves to the first installed and signed-in
 * one, so whichever agent the user has works without opening the picker.
 */
export function selectReadyAgent(
  current: AgentModelSelection,
  providers: readonly ProviderDetectionStatus[],
  catalog: Readonly<Partial<Record<AgentProvider, readonly ModelCatalogEntry[]>>>,
): AgentModelSelection {
  const ready = new Set(
    providers.filter((p) => p.installed && p.authenticated).map((p) => p.provider),
  );
  if (ready.has(current.provider)) return current;
  for (const provider of AGENT_PROVIDERS) {
    const model = ready.has(provider) ? catalog[provider]?.[0]?.slug : undefined;
    if (model) return agentModelSelectionSchema.parse({ provider, model });
  }
  return current;
}
