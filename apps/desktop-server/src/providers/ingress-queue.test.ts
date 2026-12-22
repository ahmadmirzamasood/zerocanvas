import type { ProviderRuntimeEvent } from "@zerocanvas/protocol";
import { describe, expect, it } from "vitest";
import { BoundedEventQueue } from "./ingress-queue.ts";

const TS = "2026-12-12T18:00:00.000Z";

function delta(text: string, sessionId = "s1"): ProviderRuntimeEvent {
  return {
    type: "turn.delta",
    sessionId,
    turnId: "t1",
    text,
    timestamp: TS,
  };
}

describe("BoundedEventQueue", () => {
  it("delivers events strictly in FIFO order for async consumers", async () => {
    const received: string[] = [];
    const queue = new BoundedEventQueue({
      maxSize: 8,
      now: () => TS,
      onEvent: async (ev) => {
        await new Promise((r) => setTimeout(r, 2));
        if (ev.type === "turn.delta") received.push(ev.text);
      },
    });

    queue.enqueue(delta("a"));
    queue.enqueue(delta("b"));
    queue.enqueue(delta("c"));
    await queue.flush();

    expect(received).toEqual(["a", "b", "c"]);
    expect(queue.stats().totalDropped).toBe(0);
  });

  it("drops overflow deltas, preserves terminal events, and emits queue.overflow", async () => {
    let releaseFirst = () => {};
    const received: ProviderRuntimeEvent[] = [];

    const queue = new BoundedEventQueue({
      maxSize: 2,
      now: () => TS,
      onEvent: async (ev) => {
        received.push(ev);
        if (received.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
      },
    });

    // First item starts draining after microtask; wait for it to enter onEvent.
    queue.enqueue(delta("first"));
    await new Promise((r) => setTimeout(r, 5));

    // Queue capacity is 2: d1 and d2 fit, d3 and d4 overflow and drop.
    expect(queue.enqueue(delta("d1")).accepted).toBe(true);
    expect(queue.enqueue(delta("d2")).accepted).toBe(true);
    expect(queue.enqueue(delta("d3")).accepted).toBe(false);
    expect(queue.enqueue(delta("d4")).accepted).toBe(false);

    // Terminal event evicts the oldest droppable (d1) so it is never lost.
    const completed: ProviderRuntimeEvent = {
      type: "turn.completed",
      sessionId: "s1",
      turnId: "t1",
      outputText: "done",
      timestamp: TS,
    };
    expect(queue.enqueue(completed).accepted).toBe(true);

    releaseFirst();
    await queue.flush();

    expect(queue.stats().totalDropped).toBe(3);
    expect(received.some((e) => e.type === "queue.overflow" && e.droppedCount === 3)).toBe(true);
    expect(received.at(-1)).toEqual(completed);
    const deltaTexts = received.filter((e) => e.type === "turn.delta").map((e) => e.text);
    expect(deltaTexts).toEqual(["first", "d2"]);
  });
});
