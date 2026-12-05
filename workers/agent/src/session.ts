/**
 * AgentSession: one Durable Object per (project, user) (ARCHITECTURE §9). It holds the
 * conversation, runs one turn at a time, streams progress to the editor's sockets, commits each
 * turn to ProjectRoom as one transaction and keeps the inverses for "undo turn".
 */
import { DurableObject } from "cloudflare:workers";
import { METRICS, PLANS, usagePeriod } from "@zerocanvas/billing";
import { createDb, forWorkspace } from "@zerocanvas/db";
import { openSecret } from "@zerocanvas/integrations";
import type { ProjectDocument } from "@zerocanvas/model";
import { applyTransaction, type Op } from "@zerocanvas/ops";
import {
  type AgentChatItem,
  type AgentServerMessage,
  agentClientMessageSchema,
  ROOM_PROTOCOL,
  type RoomClaims,
} from "@zerocanvas/protocol";
import { DEFAULT_MODEL_CALL_BUDGET, DEFAULT_OP_BUDGET, runTurn } from "./loop.ts";
import { creditMeter, ownKeyMeter } from "./meter.ts";
import { MockProvider } from "./mock-provider.ts";
import { systemPrompt, turnContext } from "./prompt.ts";
import {
  AnthropicProvider,
  DEEP_MODEL,
  DEFAULT_MODEL,
  type Message,
  type ModelProvider,
} from "./provider.ts";
import { resolveSkills, skillsPrompt } from "./skills.ts";

export const CLAIMS_HEADER = "x-zerocanvas-agent-claims";
const MAX_MESSAGE_BYTES = 64 * 1024;
const UNDO_DEPTH = 10;
/** Older turns are dropped from the model's context past this size (characters of JSON). */
const HISTORY_MAX_CHARS = 400_000;

type RoomRpc = {
  agentDocument(claims: RoomClaims): Promise<ProjectDocument>;
  agentTransaction(
    claims: RoomClaims,
    txId: string,
    ops: unknown[],
    summary?: string,
  ): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }>;
};

type UndoEntry = { txId: string; inverse: Op[] };

export class AgentSession extends DurableObject<Env> {
  private abort: AbortController | null = null;

  override async fetch(request: Request): Promise<Response> {
    const claims = JSON.parse(request.headers.get(CLAIMS_HEADER) ?? "null") as RoomClaims | null;
    if (!claims) return new Response("Missing claims", { status: 400 });
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(claims);
    this.send(server, {
      t: "hello",
      busy: this.abort !== null,
      history: (await this.ctx.storage.get<AgentChatItem[]>("chat")) ?? [],
      canUndo: ((await this.ctx.storage.get<UndoEntry[]>("undo")) ?? []).length > 0,
    });
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": ROOM_PROTOCOL },
    });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const claims = ws.deserializeAttachment() as RoomClaims;
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (raw.length > MAX_MESSAGE_BYTES)
      return this.send(ws, { t: "error", code: "TOO_LARGE", message: "Message is too large." });
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "Expected JSON." });
    }
    const parsed = agentClientMessageSchema.safeParse(json);
    if (!parsed.success)
      return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "Unknown message." });
    const msg = parsed.data;
    if (msg.t === "stop") {
      this.abort?.abort();
      return;
    }
    if (claims.role === "viewer")
      return this.send(ws, {
        t: "error",
        code: "FORBIDDEN",
        message: "You can view this project but not edit it.",
      });
    // Verified email before the agent spends anything (SECURITY "Abuse / cost").
    if (msg.t === "turn" && claims.ev !== true)
      return this.send(ws, {
        t: "error",
        code: "EMAIL_NOT_VERIFIED",
        message: "Verify your email address to use the agent; the link is in your inbox.",
      });
    if (this.abort)
      return this.send(ws, {
        t: "error",
        code: "BUSY",
        message: "The agent is still working. Stop it first.",
      });
    if (msg.t === "reset") {
      await this.ctx.storage.delete(["history", "chat", "undo"]);
      return this.broadcast({ t: "hello", busy: false, history: [], canUndo: false });
    }
    if (msg.t === "undo") return this.undo(claims);
    // Not awaited: Stop must reach this object while the turn streams.
    this.ctx.waitUntil(this.turn(claims, msg));
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, reason);
    } catch {
      // Already closed.
    }
  }

  private room(claims: RoomClaims): RoomRpc {
    return this.env.PROJECT_ROOM.getByName(claims.pid) as unknown as RoomRpc;
  }

  private async provider(claims: RoomClaims): Promise<ModelProvider | string> {
    const env = this.env as Env & AgentSecrets;
    if (env.ZEROCANVAS_ENV === "local" && env.ZEROCANVAS_AGENT_MOCK === "1")
      return new MockProvider();
    if (PLANS[claims.plan].features.byoAnthropicKey && env.INTEGRATIONS_KEY) {
      const row = await forWorkspace(createDb(env.DB), claims.ws).integrations.get("anthropic");
      const key = row
        ? await openSecret(row.encryptedToken, env.INTEGRATIONS_KEY, {
            workspaceId: claims.ws,
            provider: "anthropic",
          })
        : null;
      if (key) return new AnthropicProvider(key, true);
    }
    if (env.ANTHROPIC_API_KEY) return new AnthropicProvider(env.ANTHROPIC_API_KEY, false);
    return "The agent isn't set up in this environment yet.";
  }

  private async turn(
    claims: RoomClaims,
    msg: Extract<ReturnType<typeof agentClientMessageSchema.parse>, { t: "turn" }>,
  ) {
    const abort = new AbortController();
    this.abort = abort;
    const turnId = `agent-${crypto.randomUUID()}`;
    this.broadcast({ t: "turn_start", turnId });
    const chat = (await this.ctx.storage.get<AgentChatItem[]>("chat")) ?? [];
    chat.push({ role: "user", text: msg.text });
    let assistantText = "";
    const repos = forWorkspace(createDb(this.env.DB), claims.ws);
    let leased = false;
    try {
      const plan = PLANS[claims.plan];
      // One slot per running turn across the workspace's projects and people (BILLING §3).
      leased = await repos.agentRuns.acquire(turnId, plan.limits.concurrentAgentRuns);
      if (!leased)
        throw new TurnError(
          plan.limits.concurrentAgentRuns === 1
            ? `The ${plan.name} plan runs one agent at a time, and another project in this workspace is using it. Try again when it finishes.`
            : `The ${plan.name} plan runs ${plan.limits.concurrentAgentRuns} agents at a time, and all are busy in this workspace. Try again when one finishes.`,
        );
      const provider = await this.provider(claims);
      if (typeof provider === "string") throw new TurnError(provider);
      const room = this.room(claims);
      const doc = await room.agentDocument(claims);
      const period = usagePeriod(new Date());
      // Top-up packs (P10-2) raise this month's allowance.
      const meter = provider.ownKey
        ? ownKeyMeter
        : creditMeter(
            repos.usage,
            period,
            plan.limits.agentCreditsPerMonth +
              (await repos.billing.topupTotal(period, METRICS.agentCredits)),
          );
      const skills = await resolveSkills(
        msg.skills,
        plan.limits.customSkills > 0 ? (id) => repos.skills.get(id) : null,
      );
      const result = await runTurn({
        provider,
        model: msg.deep ? DEEP_MODEL : DEFAULT_MODEL,
        system: systemPrompt(skillsPrompt(skills), turnContext(doc, msg)),
        history: (await this.ctx.storage.get<Message[]>("history")) ?? [],
        userText: msg.text,
        doc,
        limits: plan.limits,
        budget: {
          toolCalls: plan.limits.agentToolCallsPerTurn,
          ops: DEFAULT_OP_BUDGET,
          modelCalls: DEFAULT_MODEL_CALL_BUDGET,
        },
        meter,
        context: (await import("./tools-context.ts")).toolContext(this.env, claims),
        signal: abort.signal,
        emit: (m) => {
          if (m.t === "text") assistantText += m.delta;
          if (m.t === "tool" && m.status !== "running")
            chat.push({
              role: "tool",
              name: m.name,
              ok: m.status === "ok",
              summary: m.summary ?? "",
            });
          this.broadcast(m);
        },
      });
      let status = result.status;
      let message = result.message;
      let changes = 0;
      if (result.ops.length) {
        // One transaction for the whole turn, against the room's current document.
        const current = await room.agentDocument(claims);
        const applied = applyTransaction(current, result.ops, plan.limits);
        const committed = applied.ok
          ? await room.agentTransaction(claims, turnId, result.ops, msg.text)
          : { ok: false as const, error: applied.error };
        if (committed.ok && applied.ok) {
          changes = result.ops.length;
          const undo = (await this.ctx.storage.get<UndoEntry[]>("undo")) ?? [];
          undo.push({ txId: turnId, inverse: applied.inverse });
          await this.ctx.storage.put("undo", undo.slice(-UNDO_DEPTH));
        } else {
          status = "failed";
          message = `The changes couldn't be saved: ${committed.ok ? "" : committed.error.message}`;
        }
      }
      await this.ctx.storage.put("history", trimHistory(result.history));
      if (assistantText) chat.push({ role: "assistant", text: assistantText });
      await this.ctx.storage.put("chat", chat.slice(-200));
      this.broadcast({
        t: "turn_end",
        turnId,
        status,
        message,
        changes,
        credits: result.credits,
        creditsLeft: result.creditsLeft,
        canUndo: ((await this.ctx.storage.get<UndoEntry[]>("undo")) ?? []).length > 0,
      });
    } catch (e) {
      const message = e instanceof TurnError ? e.message : "The agent hit an error. Try again.";
      if (!(e instanceof TurnError))
        console.error("AgentSession turn failed", {
          project: claims.pid,
          error: e instanceof Error ? e.name : "unknown",
        });
      await this.ctx.storage.put("chat", chat.slice(-200));
      this.broadcast({
        t: "turn_end",
        turnId,
        status: "failed",
        message,
        changes: 0,
        credits: 0,
        creditsLeft: null,
        canUndo: false,
      });
    } finally {
      this.abort = null;
      if (leased) await repos.agentRuns.release(turnId).catch(() => {});
    }
  }

  private async undo(claims: RoomClaims) {
    const undo = (await this.ctx.storage.get<UndoEntry[]>("undo")) ?? [];
    const last = undo.pop();
    if (!last)
      return this.broadcast({
        t: "undone",
        ok: false,
        message: "Nothing to undo.",
        canUndo: false,
      });
    const result = await this.room(claims).agentTransaction(
      claims,
      `undo-${last.txId}`.slice(0, 64),
      last.inverse,
      "Undid the agent's last turn",
    );
    if (result.ok) await this.ctx.storage.put("undo", undo);
    this.broadcast({
      t: "undone",
      ok: result.ok,
      message: result.ok
        ? undefined
        : "That turn can't be undone: the layers it changed were edited since.",
      canUndo: (result.ok ? undo : [...undo, last]).length > 0,
    });
  }

  private broadcast(msg: AgentServerMessage) {
    for (const ws of this.ctx.getWebSockets()) this.send(ws, msg);
  }

  private send(ws: WebSocket, msg: AgentServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Closed; the editor reconnects and gets `hello`.
    }
  }
}

class TurnError extends Error {}

export type AgentSecrets = {
  ROOM_TOKEN_SECRET: string;
  INTEGRATIONS_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  ZEROCANVAS_AGENT_MOCK?: string;
};

/** Drops the oldest whole turns (each starts with a plain-text user message) past the cap. */
export function trimHistory(history: Message[]): Message[] {
  let out = history;
  while (JSON.stringify(out).length > HISTORY_MAX_CHARS) {
    const next = out.findIndex(
      (m, i) => i > 0 && m.role === "user" && typeof m.content === "string",
    );
    if (next <= 0) return [];
    out = out.slice(next);
  }
  return out;
}
