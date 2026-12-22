import { describe, expect, it } from "vitest";
import worker from "./index.ts";

const env = { ROOM_TOKEN_SECRET: "x".repeat(40) } as unknown as Parameters<typeof worker.fetch>[1];

describe("zerocanvas-agent worker", () => {
  it("answers a health check", async () => {
    const res = await worker.fetch(new Request("http://agent/health"), env);
    expect(await res.json()).toEqual({ worker: "zerocanvas-agent", ok: true });
  });

  it("no longer serves agent chat sockets", async () => {
    const upgrade = { Upgrade: "websocket" };
    const res = await worker.fetch(
      new Request("http://agent/sessions/p1", { headers: upgrade }),
      env,
    );
    expect(res.status).toBe(404);
  });
});
