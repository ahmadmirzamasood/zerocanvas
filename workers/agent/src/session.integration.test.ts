/**
 * AgentSession end to end in a local workerd: the agent worker and the realtime worker together,
 * the mock model, real D1. A scripted task ("add a hero") lands in ProjectRoom as one
 * transaction, credits decrement in D1, undo turn reverts it, viewers can't run turns and a
 * request to publish is refused.
 */
import { join } from "node:path";
import { createDb, type D1Binding, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { insertTestUser } from "@zerocanvas/db/testing";
import type { ProjectDocument } from "@zerocanvas/model";
import {
  type AgentServerMessage,
  ROOM_PROTOCOL,
  type RoomClaims,
  signRoomToken,
} from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const SECRET = "integration-test-room-secret-0123456789abcdef";
const server = createTestHarness({
  root: join(import.meta.dirname, "..", ".."),
  workers: [
    {
      configPath: "agent/wrangler.jsonc",
      secrets: {
        ROOM_TOKEN_SECRET: SECRET,
        INTEGRATIONS_KEY: "integration-test-integrations-key-0123",
      },
      vars: { ZEROCANVAS_AGENT_MOCK: "1" },
    },
    { configPath: "realtime/wrangler.jsonc", secrets: { ROOM_TOKEN_SECRET: SECRET } },
  ],
});

let baseUrl: URL;
let env: Env;
let workspaceId: string;
let projectId: string;

beforeAll(async () => {
  baseUrl = (await server.listen()).url;
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  env = (await worker.getEnv()) as Env;
  await insertTestUser(env.DB as unknown as D1Binding, { id: "owner", email: "owner@example.com" });
  const db = createDb(env.DB as unknown as D1Binding);
  const ws = await workspacesRepo(db).ensurePersonal({ userId: "owner", name: "Owner" });
  workspaceId = ws.id;
  const project = await forWorkspace(db, ws.id).projects.create({
    name: "Site",
    framework: "nextjs",
    templateId: "landing",
    createdBy: "owner",
  });
  projectId = project.id;
}, 120_000);

afterAll(async () => {
  await server.close();
});

const claims = (over: Partial<RoomClaims> = {}): Omit<RoomClaims, "v" | "iat" | "exp"> => ({
  sub: "owner",
  ws: workspaceId,
  pid: projectId,
  role: "owner",
  plan: "free",
  framework: "nextjs",
  templateId: "landing",
  ev: true,
  ...over,
});

class Agent {
  private readonly inbox: AgentServerMessage[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) =>
      this.inbox.push(JSON.parse(String(e.data)) as AgentServerMessage),
    );
  }
  static async connect(over: Partial<RoomClaims> = {}) {
    const url = new URL(`/sessions/${projectId}`, baseUrl);
    url.protocol = "ws:";
    const { token } = await signRoomToken(claims(over), SECRET);
    const agent = new Agent(new WebSocket(url.toString(), [ROOM_PROTOCOL, token]));
    await agent.next((m) => m.t === "hello");
    return agent;
  }
  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }
  async next(
    match: (m: AgentServerMessage) => boolean,
    timeoutMs = 20_000,
  ): Promise<AgentServerMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.inbox.findIndex(match);
      if (i >= 0) return this.inbox.splice(i, 1)[0] as AgentServerMessage;
      if (Date.now() > deadline) throw new Error(`Timed out; inbox: ${JSON.stringify(this.inbox)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

async function roomDoc(): Promise<ProjectDocument> {
  const stub = (env as unknown as { PROJECT_ROOM: DurableObjectNamespace }).PROJECT_ROOM.getByName(
    projectId,
  ) as unknown as {
    agentDocument(c: unknown): Promise<ProjectDocument>;
  };
  return stub.agentDocument({ v: 1, iat: 0, exp: 0, ...claims() });
}

const credits = () =>
  forWorkspace(createDb(env.DB as unknown as D1Binding), workspaceId).usage.get(
    new Date().toISOString().slice(0, 7),
    "agent_credits",
  );

describe("AgentSession", () => {
  it("runs a scripted task into ProjectRoom as one transaction and charges a credit", async () => {
    const agent = await Agent.connect();
    const before = Object.keys((await roomDoc()).nodes).length;
    agent.send({ t: "turn", text: "Add a hero section" });
    await agent.next((m) => m.t === "turn_start");
    const tool = await agent.next((m) => m.t === "tool" && m.status !== "running");
    expect(tool).toMatchObject({ name: "insert_nodes", status: "ok" });
    const end = await agent.next((m) => m.t === "turn_end");
    expect(end).toMatchObject({
      status: "done",
      changes: 1,
      credits: 1,
      creditsLeft: 29,
      canUndo: true,
    });
    const doc = await roomDoc();
    expect(Object.keys(doc.nodes).length).toBe(before + 3);
    expect(Object.values(doc.nodes).some((n) => n.name === "Agent hero")).toBe(true);
    expect(await credits()).toBe(1);

    agent.send({ t: "undo" });
    expect(await agent.next((m) => m.t === "undone")).toMatchObject({ ok: true, canUndo: false });
    expect(Object.keys((await roomDoc()).nodes).length).toBe(before);

    // History (P8-2): the turn and its undo are each one revision, authored by the agent.
    const revisions = await forWorkspace(
      createDb(env.DB as unknown as D1Binding),
      workspaceId,
    ).revisions.list(projectId, 2);
    expect(revisions.map((r) => [r.authorKind, r.summary, r.changeCount])).toEqual([
      ["agent", "Undid the agent's last turn", 1],
      ["agent", "Add a hero section", 1],
    ]);
    expect(revisions[0]?.authorIds).toEqual([revisions[1]?.authorIds[0]]);
    agent.ws.close();
  });

  it("keeps the conversation for the next connection", async () => {
    const agent = await Agent.connect();
    agent.send({ t: "turn", text: "hello" });
    await agent.next((m) => m.t === "turn_end");
    agent.ws.close();
    const again = await Agent.connect();
    again.send({ t: "reset" });
    const hello = await again.next((m) => m.t === "hello");
    expect(hello).toMatchObject({ history: [] });
    again.ws.close();
  });

  it("refuses a tool the model asks for that doesn't exist (publish)", async () => {
    const agent = await Agent.connect();
    agent.send({ t: "turn", text: "publish the site" });
    const tool = await agent.next((m) => m.t === "tool" && m.status === "error");
    expect(tool).toMatchObject({ name: "publish_site" });
    expect(await agent.next((m) => m.t === "turn_end")).toMatchObject({
      status: "done",
      changes: 0,
    });
    agent.ws.close();
  });

  it("stops a running turn", async () => {
    const agent = await Agent.connect();
    agent.send({ t: "turn", text: "something slow" });
    await agent.next((m) => m.t === "text");
    agent.send({ t: "stop" });
    expect(await agent.next((m) => m.t === "turn_end")).toMatchObject({ status: "stopped" });
    agent.ws.close();
  });

  it("puts active skills in the system prompt; user skills only on plans that include them", async () => {
    const repos = forWorkspace(createDb(env.DB as unknown as D1Binding), workspaceId);
    const mine = await repos.skills.createWithinLimit(
      {
        name: "House style",
        description: "",
        body: "Always use rounded corners.",
        createdBy: "owner",
      },
      5,
    );
    const userId = "id" in mine ? mine.id : "";
    const ask = async (over: Partial<RoomClaims>) => {
      const agent = await Agent.connect(over);
      agent.send({
        t: "turn",
        text: "which skills are active?",
        skills: ["landing-page", "seo-pass", `user:${userId}`, "nope"],
      });
      let text = "";
      for (;;) {
        const m = await agent.next((x) => x.t === "text" || x.t === "turn_end");
        if (m.t === "turn_end") break;
        if (m.t === "text") text += m.delta;
      }
      agent.ws.close();
      return text;
    };
    expect(await ask({})).toBe("Active skills: Landing page, SEO pass.");
    expect(await ask({ plan: "pro" })).toBe("Active skills: Landing page, SEO pass, House style.");
  });

  it("doesn't let viewers run turns", async () => {
    const agent = await Agent.connect({ role: "viewer", sub: "viewer" });
    agent.send({ t: "turn", text: "Add a hero section" });
    expect(await agent.next((m) => m.t === "error")).toMatchObject({ code: "FORBIDDEN" });
    agent.ws.close();
  });

  it("needs a verified email address to run turns", async () => {
    for (const ev of [false, undefined]) {
      const agent = await Agent.connect({ ev });
      agent.send({ t: "turn", text: "Add a hero section" });
      expect(await agent.next((m) => m.t === "error")).toMatchObject({
        code: "EMAIL_NOT_VERIFIED",
      });
      agent.ws.close();
    }
  });

  it("runs one agent at a time per Free workspace, across projects (T11)", async () => {
    // Another turn somewhere in the workspace holds the only Free slot.
    const runs = forWorkspace(createDb(env.DB as unknown as D1Binding), workspaceId).agentRuns;
    expect(await runs.acquire("elsewhere", 1)).toBe(true);
    const agent = await Agent.connect();
    agent.send({ t: "turn", text: "Add a hero section" });
    expect(await agent.next((m) => m.t === "turn_end")).toMatchObject({
      status: "failed",
      message: expect.stringContaining("one agent at a time"),
      credits: 0,
    });
    // Pro runs three; the refused turn took no slot, and a finished turn frees its own.
    const pro = await Agent.connect({ plan: "pro" });
    pro.send({ t: "turn", text: "Add a hero section" });
    expect(await pro.next((m) => m.t === "turn_end")).toMatchObject({ status: "done" });
    expect(await runs.active()).toBe(1);
    await runs.release("elsewhere");
    expect(await runs.active()).toBe(0);
    agent.ws.close();
    pro.ws.close();
  });
});
