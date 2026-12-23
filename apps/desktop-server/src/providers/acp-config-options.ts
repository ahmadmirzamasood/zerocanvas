/**
 * Reads the model and effort choices an ACP agent offers (`configOptions` on a session) and turns
 * them into ZeroCanvas catalog entries (`docs/engineering/DESKTOP_AGENTS.md §4.2`).
 */
import {
  type AcpProvider,
  acpDefaultModelSlug,
  type EffortOption,
  type ModelCatalogEntry,
} from "@zerocanvas/protocol";
import { asRecord, asRecords, asText } from "./acp-connection.ts";

const MAX_MODELS = 300;

export type AcpSelectOption = {
  id: string;
  current: string;
  values: { value: string; name: string; description?: string }[];
};

export type AcpConfigOptions = { model?: AcpSelectOption; effort?: AcpSelectOption };

/** Reads the `configOptions` of a `session/new` or `session/set_config_option` result. */
export function parseConfigOptions(result: unknown): AcpConfigOptions {
  const options = asRecords(asRecord(result)?.configOptions);
  const find = (category: string): AcpSelectOption | undefined => {
    const option = options.find((o) => o.category === category && o.type === "select");
    const id = asText(option?.id);
    const current = asText(option?.currentValue);
    if (!option || !id || !current) return undefined;
    const values = asRecords(option.options)
      .flatMap((entry) => ("options" in entry ? asRecords(entry.options) : [entry]))
      .flatMap((entry) => {
        const value = asText(entry.value);
        if (!value) return [];
        const description = asText(entry.description);
        return [
          { value, name: asText(entry.name) ?? value, ...(description ? { description } : {}) },
        ];
      });
    return { id, current, values };
  };
  return { model: find("model"), effort: find("thought_level") };
}

export function catalogFromConfigOptions(
  provider: AcpProvider,
  { model, effort }: AcpConfigOptions,
): ModelCatalogEntry[] {
  const entry = (slug: string, label: string, levels: EffortOption[]): ModelCatalogEntry => ({
    slug,
    label,
    capabilities: {
      reasoningEffortLevels: levels,
      supportsFastMode: false,
      supportsThinkingToggle: false,
      promptInjectedEffortLevels: [],
      contextWindowOptions: [],
    },
  });
  const levels = (effort?.values ?? []).map(
    ({ value, name, description }): EffortOption => ({
      value,
      label: name,
      ...(description ? { description } : {}),
      ...(value === effort?.current ? { isDefault: true as const } : {}),
    }),
  );
  const currentName = model?.values.find((v) => v.value === model.current)?.name;
  return [
    entry(
      acpDefaultModelSlug(provider),
      currentName ? `Default (${currentName})` : "Default",
      levels,
    ),
    // Agents list the effort levels of the current model only; others may have different ones.
    ...(model?.values ?? [])
      .slice(0, MAX_MODELS)
      .map(({ value, name }) => entry(value, name, value === model?.current ? levels : [])),
  ];
}
