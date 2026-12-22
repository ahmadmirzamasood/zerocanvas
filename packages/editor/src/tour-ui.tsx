"use client";

/**
 * The editor tour's card (P10-6). Non-modal: the editor stays usable, so someone can try what a
 * step describes. Focus moves to the card on each step and back where it was when the tour
 * closes; Escape closes it, the arrow keys move between steps.
 */
import { Button } from "@zerocanvas/ui/components/button";
import { XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { type CardPlacement, placeCard, TOUR_STEPS } from "./tour.ts";

type Rect = { top: number; left: number; width: number; height: number };

function targetRect(target: string): Rect | null {
  const el = document.querySelector(`[data-tour="${target}"]`);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return r.width && r.height
    ? { top: r.top, left: r.left, width: r.width, height: r.height }
    : null;
}

export function EditorTour({ onClose }: { onClose: () => void }) {
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [place, setPlace] = useState<CardPlacement | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const bodyId = useId();
  const step = TOUR_STEPS[index] ?? TOUR_STEPS[0];
  const last = index === TOUR_STEPS.length - 1;

  const measure = useCallback(() => {
    if (!step) return;
    const r = targetRect(step.target);
    setRect(r);
    const c = card.current?.getBoundingClientRect();
    setPlace(
      placeCard(
        r,
        { width: c?.width ?? 320, height: c?.height ?? 180 },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }, [step]);

  useLayoutEffect(measure, [measure]);
  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  // Focus returns to where it was when the tour opened.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    return () => before?.focus?.();
  }, []);
  // Focus moves on every step, once the card is placed: a hidden card can't take focus.
  const placed = place !== null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: index is what moves focus
  useEffect(() => {
    if (placed) card.current?.focus();
  }, [index, placed]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    } else if (e.key === "ArrowRight" && !last) {
      e.preventDefault();
      setIndex(index + 1);
    } else if (e.key === "ArrowLeft" && index > 0) {
      e.preventDefault();
      setIndex(index - 1);
    }
  };

  if (!step) return null;
  return (
    <>
      {rect ? (
        <div
          aria-hidden
          data-testid="tour-highlight"
          className="pointer-events-none fixed z-40 rounded-lg ring-2 ring-primary ring-offset-2 ring-offset-background motion-safe:transition-[top,left,width,height] motion-safe:duration-200"
          style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}
        />
      ) : null}
      <div
        ref={card}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="fixed z-50 grid w-80 gap-3 rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg outline-none focus-visible:ring-2 focus-visible:ring-ring"
        style={
          place ? { top: place.top, left: place.left } : { top: 0, left: 0, visibility: "hidden" }
        }
      >
        <div className="flex items-start justify-between gap-2">
          <div className="grid gap-0.5">
            <p className="text-xs text-muted-foreground tabular-nums">
              {index + 1} of {TOUR_STEPS.length}
            </p>
            <h2 id={titleId} className="text-sm font-semibold">
              {step.title}
            </h2>
          </div>
          <Button
            size="icon-sm"
            variant="ghost"
            className="-mr-1 -mt-1"
            aria-label="Close the tour"
            onClick={onClose}
          >
            <XIcon />
          </Button>
        </div>
        <p id={bodyId} className="text-sm text-muted-foreground">
          {step.body}
        </p>
        <div className="flex items-center justify-between gap-2">
          <Button size="sm" variant="ghost" className="h-7" onClick={onClose}>
            Skip tour
          </Button>
          <div className="flex gap-1">
            {index > 0 ? (
              <Button
                size="sm"
                variant="outline"
                className="h-7"
                onClick={() => setIndex(index - 1)}
              >
                Back
              </Button>
            ) : null}
            <Button
              size="sm"
              className="h-7"
              onClick={() => (last ? onClose() : setIndex(index + 1))}
            >
              {last ? "Done" : "Next"}
            </Button>
          </div>
        </div>
      </div>
    </>
  );
}
