"use client";

/**
 * Capability-driven reasoning effort bars and slider popover (`docs/engineering/DESKTOP_AGENTS.md §4.3`).
 * Automatically hidden when the selected model has an empty effort ladder.
 */
import type { EffortOption } from "@zerocanvas/protocol";
import { Popover, PopoverContent, PopoverTrigger } from "@zerocanvas/ui/components/popover";
import { type KeyboardEvent, useRef, useState, type WheelEvent } from "react";
import {
  accumulateEffortWheel,
  clampEffortIndex,
  createEffortWheelState,
  resolveEffortSliderKeyIndex,
} from "./effort-step.ts";

export type ComposerEffortBarsProps = {
  levels: readonly EffortOption[];
  value: string | null;
  onChange: (value: string) => void;
  disabled?: boolean;
};

export function ComposerEffortBars({
  levels,
  value,
  onChange,
  disabled = false,
}: ComposerEffortBarsProps) {
  const [open, setOpen] = useState(false);
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const wheelRef = useRef(createEffortWheelState());

  if (levels.length === 0) return null;

  const foundIndex = value ? levels.findIndex((l) => l.value === value) : -1;
  const defaultIndex = levels.findIndex((l) => l.isDefault);
  const activeIndex = foundIndex >= 0 ? foundIndex : Math.max(defaultIndex, 0);
  const displayIndex = hoveredIndex ?? activeIndex;
  const activeLevel = levels[activeIndex] ?? levels[0];
  const displayLevel = levels[displayIndex] ?? activeLevel;

  if (!activeLevel || !displayLevel) return null;

  const selectIndex = (idx: number) => {
    if (disabled) return;
    const clamped = clampEffortIndex(idx, levels.length);
    const next = levels[clamped];
    if (next && next.value !== activeLevel.value) {
      onChange(next.value);
    }
  };

  const handleWheel = (event: WheelEvent<HTMLElement>) => {
    if (disabled) return;
    const result = accumulateEffortWheel(wheelRef.current, event.deltaY, event.timeStamp);
    wheelRef.current = result.nextState;
    if (result.steps !== 0) {
      event.preventDefault();
      selectIndex(activeIndex + result.steps);
    }
  };

  const handleSliderKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (disabled) return;
    const next = resolveEffortSliderKeyIndex(event.key, activeIndex, levels.length);
    if (next === null) return;
    event.preventDefault();
    selectIndex(next);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <fieldset
        aria-label="Reasoning effort"
        onWheel={handleWheel}
        onMouseLeave={() => setHoveredIndex(null)}
        data-testid="composer-effort-bars"
        className="inline-flex h-7 items-center rounded-md border bg-background px-1.5 text-xs text-foreground"
      >
        <div className="flex h-3.5 items-end gap-0.5 pr-1">
          {levels.map((level, index) => {
            const filled = index <= displayIndex;
            const ratio = (index + 1) / levels.length;
            const heightPct = Math.round(35 + ratio * 65);
            return (
              <button
                key={level.value}
                type="button"
                disabled={disabled}
                aria-label={`Set reasoning effort to ${level.label}`}
                aria-pressed={index === activeIndex}
                title={level.label}
                onMouseEnter={() => setHoveredIndex(index)}
                onFocus={() => setHoveredIndex(index)}
                onBlur={() => setHoveredIndex(null)}
                onClick={() => selectIndex(index)}
                style={{ height: `${heightPct}%` }}
                className={
                  filled
                    ? "w-1.5 rounded-xs bg-foreground transition-colors disabled:opacity-50"
                    : "w-1.5 rounded-xs bg-muted-foreground/30 transition-colors hover:bg-muted-foreground/60 disabled:opacity-50"
                }
              />
            );
          })}
        </div>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={`Reasoning effort: ${activeLevel.label}`}
            title={`Reasoning effort: ${displayLevel.label} (click for slider or scroll)`}
            onKeyDown={handleSliderKeyDown}
            className="max-w-20 truncate rounded px-1 py-0.5 font-medium transition-colors hover:bg-accent disabled:pointer-events-none disabled:opacity-50"
          >
            {displayLevel.label}
          </button>
        </PopoverTrigger>
      </fieldset>
      <PopoverContent
        align="start"
        side="top"
        className="w-64 p-3"
        onWheel={handleWheel}
        data-testid="composer-effort-popover"
      >
        <div className="grid gap-2.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium">Reasoning effort</span>
            <span className="text-muted-foreground">{activeLevel.label}</span>
          </div>

          <div
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-label="Reasoning effort"
            aria-valuemin={0}
            aria-valuemax={levels.length - 1}
            aria-valuenow={activeIndex}
            aria-valuetext={activeLevel.label}
            onKeyDown={handleSliderKeyDown}
            className="flex h-6 cursor-pointer items-center gap-1 rounded-md bg-muted/60 px-1.5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {levels.map((level, index) => {
              const filled = index <= activeIndex;
              return (
                <button
                  key={level.value}
                  type="button"
                  tabIndex={-1}
                  disabled={disabled}
                  aria-label={level.label}
                  onClick={() => selectIndex(index)}
                  className={
                    filled
                      ? "h-2 flex-1 rounded-xs bg-foreground transition-colors"
                      : "h-2 flex-1 rounded-xs bg-muted-foreground/25 transition-colors hover:bg-muted-foreground/45"
                  }
                />
              );
            })}
          </div>

          <div className="grid gap-1" role="listbox" aria-label="Effort levels">
            {levels.map((level, index) => {
              const selected = index === activeIndex;
              return (
                <button
                  key={level.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={disabled}
                  onClick={() => {
                    selectIndex(index);
                    setOpen(false);
                  }}
                  className={
                    selected
                      ? "flex items-start justify-between gap-2 rounded-md bg-accent px-2 py-1.5 text-left text-xs text-accent-foreground"
                      : "flex items-start justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent/60"
                  }
                >
                  <span className="grid gap-0.5">
                    <span className="font-medium">{level.label}</span>
                    {level.description ? (
                      <span className="text-[11px] text-muted-foreground">{level.description}</span>
                    ) : null}
                  </span>
                  {level.controlSource === "prompt-prefix" ? (
                    <span className="shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] text-muted-foreground">
                      Prompt
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
