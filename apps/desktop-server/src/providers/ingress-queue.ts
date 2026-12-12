/**
 * Bounded event ingress queue for local ProviderAdapters (P11-4, `DESKTOP_AGENTS.md §3.2`).
 *
 * Guarantees FIFO delivery to slow consumers without unbounded memory growth. Under overflow,
 * high-volume delta/tool events are dropped first while terminal/lifecycle events are preserved,
 * and a canonical `queue.overflow` event reports the dropped count.
 */
import type { ProviderRuntimeEvent } from "@zerocanvas/protocol";

const DROPPABLE_TYPES = new Set<ProviderRuntimeEvent["type"]>([
  "turn.delta",
  "turn.tool",
  "queue.overflow",
]);

export type BoundedEventQueueOptions = {
  maxSize?: number;
  onEvent: (event: ProviderRuntimeEvent) => void | Promise<void>;
  onError?: (err: unknown, event: ProviderRuntimeEvent) => void;
  now?: () => string;
};

export type QueueStats = {
  queued: number;
  maxSize: number;
  totalDropped: number;
};

export class BoundedEventQueue {
  private readonly maxSize: number;
  private readonly onEvent: (event: ProviderRuntimeEvent) => void | Promise<void>;
  private readonly onError?: (err: unknown, event: ProviderRuntimeEvent) => void;
  private readonly now: () => string;

  private readonly items: ProviderRuntimeEvent[] = [];
  private readonly droppedBySession = new Map<string, number>();
  private totalDropped = 0;
  private draining = false;
  private drainWaiters: Array<() => void> = [];

  constructor(options: BoundedEventQueueOptions) {
    const maxSize = options.maxSize ?? 256;
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new Error("BoundedEventQueue maxSize must be a positive integer.");
    }
    this.maxSize = maxSize;
    this.onEvent = options.onEvent;
    this.onError = options.onError;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  enqueue(event: ProviderRuntimeEvent): { accepted: boolean } {
    const droppable = DROPPABLE_TYPES.has(event.type);

    if (this.items.length < this.maxSize) {
      this.items.push(event);
      this.scheduleDrain();
      return { accepted: true };
    }

    if (droppable) {
      this.recordDrop(event.sessionId);
      return { accepted: false };
    }

    // Preserve lifecycle and terminal events by evicting the oldest droppable event if one exists.
    const evictIdx = this.items.findIndex((queued) => DROPPABLE_TYPES.has(queued.type));
    if (evictIdx !== -1) {
      const [evicted] = this.items.splice(evictIdx, 1);
      if (evicted) this.recordDrop(evicted.sessionId);
    }
    this.items.push(event);
    this.scheduleDrain();
    return { accepted: true };
  }

  stats(): QueueStats {
    return {
      queued: this.items.length,
      maxSize: this.maxSize,
      totalDropped: this.totalDropped,
    };
  }

  async flush(): Promise<void> {
    if (!this.draining && this.items.length === 0 && this.droppedBySession.size === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
      this.scheduleDrain();
    });
  }

  private recordDrop(sessionId: string): void {
    this.totalDropped += 1;
    this.droppedBySession.set(sessionId, (this.droppedBySession.get(sessionId) ?? 0) + 1);
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    queueMicrotask(() => {
      void this.drain();
    });
  }

  private async deliver(event: ProviderRuntimeEvent): Promise<void> {
    try {
      await this.onEvent(event);
    } catch (err) {
      this.onError?.(err, event);
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.items.length > 0 || this.droppedBySession.size > 0) {
        const next = this.items.shift();
        if (next) {
          const dropped = this.droppedBySession.get(next.sessionId);
          if (dropped && dropped > 0) {
            this.droppedBySession.delete(next.sessionId);
            await this.deliver({
              type: "queue.overflow",
              sessionId: next.sessionId,
              droppedCount: dropped,
              timestamp: this.now(),
            });
          }
          await this.deliver(next);
          continue;
        }

        // Flush any remaining overflow summaries once the main queue is empty.
        const entry = this.droppedBySession.entries().next().value;
        if (!entry) break;
        const [sessionId, droppedCount] = entry;
        this.droppedBySession.delete(sessionId);
        await this.deliver({
          type: "queue.overflow",
          sessionId,
          droppedCount,
          timestamp: this.now(),
        });
      }
    } finally {
      this.draining = false;
      const waiters = this.drainWaiters.splice(0, this.drainWaiters.length);
      for (const resolve of waiters) resolve();
    }
  }
}
