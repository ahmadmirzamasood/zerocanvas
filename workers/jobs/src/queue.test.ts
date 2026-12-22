import { describe, expect, it, vi } from "vitest";
import { handleMessage, MAX_ATTEMPTS } from "./queue.ts";

const id = "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b";
const job = { type: "build", workspaceId: id, buildId: id };

const message = (body: unknown, attempts = 1) => ({
  id: "m",
  body,
  attempts,
  ack: vi.fn(),
  retry: vi.fn(),
});

describe("queue messages", () => {
  it("runs a job and acks it", async () => {
    const m = message(job);
    const jobs = { run: vi.fn(async () => {}), giveUp: vi.fn(async () => {}) };
    await handleMessage(m, jobs);
    expect(jobs.run).toHaveBeenCalledWith(job);
    expect(m.ack).toHaveBeenCalledOnce();
  });

  it("drops messages it can't read", async () => {
    const run = vi.fn(async () => {});
    for (const body of [null, "x", { type: "publish" }, { ...job, extra: 1 }]) {
      const m = message(body);
      await handleMessage(m, { run, giveUp: run });
      expect(m.ack).toHaveBeenCalledOnce();
    }
    expect(run).not.toHaveBeenCalled();
  });

  it("retries our failures, then gives up once", async () => {
    const jobs = {
      run: vi.fn(async () => {
        throw new Error("down");
      }),
      giveUp: vi.fn(async () => {}),
    };
    const first = message(job);
    await handleMessage(first, jobs);
    expect(first.retry).toHaveBeenCalledOnce();
    expect(first.ack).not.toHaveBeenCalled();
    const last = message(job, MAX_ATTEMPTS);
    await handleMessage(last, jobs);
    expect(jobs.giveUp).toHaveBeenCalledOnce();
    expect(last.ack).toHaveBeenCalledOnce();
  });
});
