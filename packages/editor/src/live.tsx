"use client";

/**
 * The parts of the editor that follow a value while it is still changing (P11-31). They
 * subscribe to the compiled drafts themselves, so dragging a color redraws the canvas and not
 * the editor around it. The browser draws its color picker on this same thread: time spent here
 * for each color is time the picker's own handle stands still.
 */
import { type ReactNode, useEffect } from "react";
import { CanvasPaint } from "./inspector/inspector.tsx";
import { type Compiled, type LiveOutput, useLive } from "./use-compiled.ts";

/** Renders `children` with the newest output, again for each draft. */
export function Live(props: {
  live: LiveOutput;
  children: (output: Compiled | null) => ReactNode;
}): ReactNode {
  return props.children(useLive(props.live));
}

/** Tells the fields inside that the canvas was redrawn; only those that measure it render. */
export function LivePaint(props: { live: LiveOutput; children: ReactNode }) {
  return <CanvasPaint.Provider value={useLive(props.live)}>{props.children}</CanvasPaint.Provider>;
}

/** Calls `painted` when the canvas has the styles of a new output. */
export function LiveEffect(props: { live: LiveOutput; painted: (output: Compiled) => void }) {
  const output = useLive(props.live);
  const { painted } = props;
  useEffect(() => {
    if (output) painted(output);
  }, [output, painted]);
  return null;
}
