"use client";

/**
 * Capability-driven model picker grouped by detected local provider, with favorites,
 * fast-mode/thinking toggles, and context-window selection (`docs/engineering/DESKTOP_AGENTS.md §4.3`).
 */
import {
  type AgentModelSelection,
  type AgentProvider,
  type ModelCatalogEntry,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDetectionStatus,
} from "@zerocanvas/protocol";
import { Input } from "@zerocanvas/ui/components/input";
import { Popover, PopoverContent, PopoverTrigger } from "@zerocanvas/ui/components/popover";
import { BrainIcon, CheckIcon, ChevronDownIcon, StarIcon, ZapIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { agentStatusHint, agentStatusLabel } from "./agent-status.ts";
import {
  capabilitiesForSelection,
  contextWindowOptionsFor,
  createSelectionForModel,
  findCatalogEntry,
  getSelectionContextWindow,
  getSelectionFastMode,
  getSelectionThinking,
  mergedCatalogFor,
  modelKey,
  setSelectionContextWindow,
  setSelectionFastMode,
  setSelectionThinking,
} from "./effort-step.ts";

export type ComposerModelPickerProps = {
  providers: readonly ProviderDetectionStatus[];
  catalog?: Readonly<Partial<Record<AgentProvider, readonly ModelCatalogEntry[]>>>;
  selection: AgentModelSelection;
  onChange: (next: AgentModelSelection) => void;
  favorites?: readonly string[];
  onToggleFavorite?: (key: string) => void;
  disabled?: boolean;
};

function statusBadgeClass(status: ProviderDetectionStatus): string {
  if (!status.installed || status.problem === "unsupported" || status.provider === "cursor") {
    return "bg-muted text-muted-foreground";
  }
  return status.authenticated
    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
    : "bg-amber-500/15 text-amber-700 dark:text-amber-300";
}

export function ComposerModelPicker({
  providers,
  catalog,
  selection,
  onChange,
  favorites = [],
  onToggleFavorite,
  disabled = false,
}: ComposerModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const activeEntry = findCatalogEntry(selection, catalog);
  const activeCapabilities = capabilitiesForSelection(selection, catalog);
  const fastMode = getSelectionFastMode(selection);
  const thinking = getSelectionThinking(selection);
  const contextOptions = contextWindowOptionsFor(activeCapabilities);
  const activeContext = getSelectionContextWindow(selection, contextOptions);
  const activeLabel = activeEntry?.label ?? selection.model;
  const activeProviderLabel = PROVIDER_DISPLAY_NAMES[selection.provider];

  const trimmed = query.trim().toLowerCase();

  const grouped = useMemo(
    () =>
      providers.map((status) => {
        const providerName = PROVIDER_DISPLAY_NAMES[status.provider];
        const models = mergedCatalogFor(status.provider, catalog).filter((m) => {
          if (!trimmed) return true;
          return (
            m.label.toLowerCase().includes(trimmed) ||
            m.slug.toLowerCase().includes(trimmed) ||
            providerName.toLowerCase().includes(trimmed)
          );
        });
        return { status, providerName, models };
      }),
    [providers, catalog, trimmed],
  );

  const favoriteItems = useMemo(() => {
    const out: Array<{ provider: AgentProvider; providerName: string; entry: ModelCatalogEntry }> =
      [];
    for (const group of grouped) {
      for (const entry of group.models) {
        if (favoriteSet.has(modelKey(group.status.provider, entry.slug))) {
          out.push({ provider: group.status.provider, providerName: group.providerName, entry });
        }
      }
    }
    return out;
  }, [grouped, favoriteSet]);

  const handlePickModel = (provider: AgentProvider, entry: ModelCatalogEntry) => {
    if (disabled) return;
    if (selection.provider === provider && selection.model === entry.slug) {
      setOpen(false);
      return;
    }
    onChange(createSelectionForModel(provider, entry.slug, entry.capabilities));
    setOpen(false);
  };

  const hasOptions =
    activeCapabilities.supportsFastMode ||
    activeCapabilities.supportsThinkingToggle ||
    contextOptions.length > 0;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Model: ${activeProviderLabel} ${activeLabel}`}
          data-testid="composer-model-picker"
          className="inline-flex h-7 max-w-44 items-center gap-1.5 rounded-md border bg-background px-2 text-xs text-foreground transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
        >
          <span className="truncate font-medium">{activeLabel}</span>
          {activeCapabilities.supportsFastMode && fastMode ? (
            <ZapIcon className="size-3 shrink-0 text-amber-500" aria-label="Fast mode on" />
          ) : null}
          <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        className="w-72 p-0"
        data-testid="composer-model-popover"
      >
        <div className="border-b p-2">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter models or providers…"
            aria-label="Filter models"
            className="h-7 text-xs"
          />
        </div>

        <div className="max-h-64 overflow-y-auto p-1.5">
          {favoriteItems.length > 0 ? (
            <fieldset className="mb-2 grid gap-0.5 border-0 p-0" aria-label="Favorites">
              <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                Favorites
              </div>
              {favoriteItems.map(({ provider, providerName, entry }) => {
                const key = modelKey(provider, entry.slug);
                const selected = selection.provider === provider && selection.model === entry.slug;
                return (
                  <ModelRow
                    key={`fav:${key}`}
                    entry={entry}
                    subtitle={providerName}
                    selected={selected}
                    favorite={true}
                    onSelect={() => handlePickModel(provider, entry)}
                    onToggleFavorite={onToggleFavorite ? () => onToggleFavorite(key) : undefined}
                  />
                );
              })}
            </fieldset>
          ) : null}

          {grouped.map(({ status, providerName, models }) => {
            if (models.length === 0) return null;
            const hint = agentStatusHint(status);
            return (
              <fieldset
                key={status.provider}
                className="mb-2 grid gap-0.5 border-0 p-0 last:mb-0"
                aria-label={providerName}
              >
                <div className="flex items-center justify-between gap-2 px-2 py-1">
                  <span className="text-[11px] font-semibold text-foreground">{providerName}</span>
                  <span
                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${statusBadgeClass(status)}`}
                  >
                    {agentStatusLabel(status)}
                  </span>
                </div>
                {hint ? (
                  <p className="px-2 pb-1 text-[11px] text-muted-foreground">{hint}</p>
                ) : null}
                {models.map((entry) => {
                  const key = modelKey(status.provider, entry.slug);
                  const selected =
                    selection.provider === status.provider && selection.model === entry.slug;
                  return (
                    <ModelRow
                      key={key}
                      entry={entry}
                      selected={selected}
                      favorite={favoriteSet.has(key)}
                      disabled={!status.installed || !status.authenticated}
                      onSelect={() => handlePickModel(status.provider, entry)}
                      onToggleFavorite={onToggleFavorite ? () => onToggleFavorite(key) : undefined}
                    />
                  );
                })}
              </fieldset>
            );
          })}
        </div>

        {hasOptions ? (
          <div
            className="grid gap-2 border-t bg-muted/30 p-2.5 text-xs"
            data-testid="composer-model-options"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              {activeCapabilities.supportsFastMode ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={fastMode}
                  disabled={disabled}
                  onClick={() => onChange(setSelectionFastMode(selection, !fastMode))}
                  className={
                    fastMode
                      ? "inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-700 dark:text-amber-300"
                      : "inline-flex items-center gap-1 rounded-md border bg-background px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                  }
                >
                  <ZapIcon className="size-3" aria-hidden />
                  Fast mode
                </button>
              ) : null}

              {activeCapabilities.supportsThinkingToggle ? (
                <button
                  type="button"
                  role="switch"
                  aria-checked={thinking}
                  disabled={disabled}
                  onClick={() => onChange(setSelectionThinking(selection, !thinking))}
                  className={
                    thinking
                      ? "inline-flex items-center gap-1 rounded-md border border-foreground/30 bg-accent px-2 py-1 text-[11px] font-medium text-accent-foreground"
                      : "inline-flex items-center gap-1 rounded-md border bg-background px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                  }
                >
                  <BrainIcon className="size-3" aria-hidden />
                  Thinking
                </button>
              ) : null}
            </div>

            {contextOptions.length > 0 ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">Context window</span>
                <fieldset
                  aria-label="Context window"
                  className="inline-flex rounded-md border bg-background p-0.5"
                >
                  {contextOptions.map((opt) => {
                    const checked = opt.value === activeContext;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        aria-pressed={checked}
                        disabled={disabled}
                        onClick={() => onChange(setSelectionContextWindow(selection, opt.value))}
                        className={
                          checked
                            ? "rounded px-1.5 py-0.5 text-[11px] font-medium bg-accent text-accent-foreground"
                            : "rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                        }
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </fieldset>
              </div>
            ) : null}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function ModelRow(props: {
  entry: ModelCatalogEntry;
  subtitle?: string;
  selected: boolean;
  favorite: boolean;
  disabled?: boolean;
  onSelect: () => void;
  onToggleFavorite?: () => void;
}) {
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        disabled={props.disabled}
        onClick={props.onSelect}
        className={
          props.selected
            ? "flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md bg-accent px-2 py-1.5 text-left text-xs font-medium text-accent-foreground disabled:opacity-50"
            : "flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent/60 disabled:opacity-50"
        }
      >
        <span className="min-w-0 truncate">
          <span>{props.entry.label}</span>
          {props.subtitle ? (
            <span className="ml-1.5 text-[10px] text-muted-foreground">{props.subtitle}</span>
          ) : null}
        </span>
        {props.selected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden /> : null}
      </button>
      {props.onToggleFavorite ? (
        <button
          type="button"
          aria-label={props.favorite ? `Unstar ${props.entry.label}` : `Star ${props.entry.label}`}
          aria-pressed={props.favorite}
          onClick={props.onToggleFavorite}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <StarIcon
            className={props.favorite ? "size-3 fill-amber-400 text-amber-500" : "size-3"}
            aria-hidden
          />
        </button>
      ) : null}
    </div>
  );
}
