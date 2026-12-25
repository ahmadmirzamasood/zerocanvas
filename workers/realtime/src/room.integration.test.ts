/**
 * ProjectRoom end to end, in a local workerd via Wrangler's test harness: room tokens (T2),
 * the socket half of tenant isolation (T1), two clients converging, idempotent resends,
 * persistence, R2 snapshots and D1 revisions.
 */
import { join } from "node:path";
import { loroToDocument } from "@zerocanvas/crdt";
import { createDb, type D1Binding, forWorkspace, workspacesRepo } from "@zerocanvas/db";
import { insertTestUser } from "@zerocanvas/db/testing";
import { diffOps } from "@zerocanvas/ops";
import { canonical } from "@zerocanvas/ops/testing";
import {
  fromBase64,
  ROOM_PROTOCOL,
  type RoomClaims,
  type RoomServerMessage,
  signRoomToken,
  toBase64,
} from "@zerocanvas/protocol";
import { LoroDoc } from "loro-crdt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestHarness } from "wrangler";

const SECRET = "integration-test-room-secret-0123456789abcdef";
const server = createTestHarness({
  root: join(import.meta.dirname, ".."),
  workers: [
    {
      configPath: "wrangler.jsonc",
      secrets: { ROOM_TOKEN_SECRET: SECRET },
      vars: { COMPACT_EVERY: "3" },
    },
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

const claims = (over: Partial<RoomClaims> = {}) => ({
  sub: "owner",
  ws: workspaceId,
  pid: projectId,
  role: "owner" as const,
  plan: "free" as const,
  framework: "nextjs" as const,
  templateId: "landing" as const,
  ...over,
});

const token = async (over: Partial<RoomClaims> = {}, now = Date.now(), secret = SECRET) =>
  (await signRoomToken(claims(over), secret, now)).token;

async function upgrade(path: string, protocols: string | null) {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (protocols) headers["Sec-WebSocket-Protocol"] = protocols;
  const res = await server.fetch(path, { headers });
  return res.status;
}

/** A WebSocket client with a Loro replica fed only by the room's updates. */
class Client {
  readonly loro = new LoroDoc();
  private readonly inbox: RoomServerMessage[] = [];
  private waiters: (() => void)[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(String(e.data)) as RoomServerMessage;
      if (msg.t === "update") this.loro.import(fromBase64(msg.data));
      this.inbox.push(msg);
      for (const w of this.waiters.splice(0)) w();
    });
  }

  static async connect(t: string, pid = projectId): Promise<Client> {
    const url = new URL(`/rooms/${pid}`, baseUrl);
    url.protocol = "ws:";
    const ws = new WebSocket(url.toString(), [ROOM_PROTOCOL, t]);
    const client = new Client(ws);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", () => reject(new Error("WebSocket failed")));
    });
    await client.next((m) => m.t === "hello");
    client.send({ t: "sync", vv: null });
    await client.next((m) => m.t === "update" && !m.txId);
    return client;
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  /** Waits for (and consumes) the first queued message matching `match`. */
  async next(
    match: (m: RoomServerMessage) => boolean,
    timeoutMs = 10_000,
  ): Promise<RoomServerMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const i = this.inbox.findIndex(match);
      if (i >= 0) return this.inbox.splice(i, 1)[0] as RoomServerMessage;
      if (Date.now() > deadline) throw new Error(`Timed out; inbox: ${JSON.stringify(this.inbox)}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  doc() {
    return loroToDocument(this.loro);
  }

  close() {
    this.ws.close();
  }
}

const text = (id: string) => ({
  id,
  type: "text",
  name: "",
  tag: "p",
  style: { desktop: {} },
  content: [{ text: id }],
});

describe("room tokens (T2) and socket isolation (T1)", () => {
  it("refuses a missing, forged, expired or other-project token", async () => {
    const path = `/rooms/${projectId}`;
    expect(await upgrade(path, null)).toBe(401);
    expect(await upgrade(path, `${ROOM_PROTOCOL}, not-a-token`)).toBe(401);
    expect(
      await upgrade(path, `${ROOM_PROTOCOL}, ${await token({}, Date.now(), `${SECRET}-forged`)}`),
    ).toBe(401);
    expect(
      await upgrade(path, `${ROOM_PROTOCOL}, ${await token({}, Date.now() - 6 * 60_000)}`),
    ).toBe(401);
    // A valid token for another project can't open this room.
    const otherProject = await token({ pid: "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b" });
    expect(await upgrade(path, `${ROOM_PROTOCOL}, ${otherProject}`)).toBe(403);
  });

  it("refuses a valid token for this project id from another workspace", async () => {
    const owner = await Client.connect(await token());
    owner.close();
    const res = await upgrade(
      `/rooms/${projectId}`,
      `${ROOM_PROTOCOL}, ${await token({ ws: "another-workspace" })}`,
    );
    expect(res).toBe(403);
  });
});

describe("ProjectRoom sync", () => {
  it("seeds the document from the template and converges two clients", async () => {
    const a = await Client.connect(await token());
    const b = await Client.connect(await token({ sub: "teammate" }));
    const doc = a.doc();
    expect(doc.id).toBe(projectId);
    expect(Object.values(doc.nodes).some((n) => n.tag === "h1")).toBe(true);
    const body = doc.pages[0]?.root as string;

    a.send({
      t: "tx",
      id: "tx-a-000001",
      ops: [{ op: "insertNodes", parentId: body, index: 0, nodes: [text("fromA")] }],
    });
    await a.next((m) => m.t === "update" && m.txId === "tx-a-000001");
    await b.next((m) => m.t === "update" && m.txId === "tx-a-000001");
    b.send({
      t: "tx",
      id: "tx-b-000001",
      ops: [{ op: "setProp", nodeId: "fromA", breakpoint: "mobile", key: "fontSize", value: 14 }],
    });
    await a.next((m) => m.t === "update" && m.txId === "tx-b-000001");
    await b.next((m) => m.t === "update" && m.txId === "tx-b-000001");

    expect(canonical(a.doc())).toBe(canonical(b.doc()));
    expect(a.doc().nodes.fromA?.style.mobile).toEqual({ fontSize: 14 });
    a.close();
    b.close();
  });

  it("rejects invalid transactions and viewers, and acks resends without reapplying", async () => {
    const a = await Client.connect(await token());
    a.send({ t: "tx", id: "tx-bad-00001", ops: [{ op: "deleteNode", nodeId: "nope" }] });
    expect(await a.next((m) => m.t === "reject")).toMatchObject({
      id: "tx-bad-00001",
      error: { code: "NOT_FOUND" },
    });

    const viewer = await Client.connect(await token({ sub: "viewer", role: "viewer" }));
    viewer.send({
      t: "tx",
      id: "tx-view-0001",
      ops: [{ op: "setSettings", settings: { lang: "de" } }],
    });
    expect(await viewer.next((m) => m.t === "reject")).toMatchObject({
      error: { code: "FORBIDDEN" },
    });

    a.send({ t: "tx", id: "tx-once-0001", ops: [{ op: "setSettings", settings: { lang: "fr" } }] });
    await a.next((m) => m.t === "update" && m.txId === "tx-once-0001");
    a.send({ t: "tx", id: "tx-once-0001", ops: [{ op: "setSettings", settings: { lang: "de" } }] });
    await a.next((m) => m.t === "ack" && m.id === "tx-once-0001");
    expect(a.doc().settings.lang).toBe("fr");

    a.send({ t: "nonsense" });
    expect(await a.next((m) => m.t === "error")).toMatchObject({ code: "BAD_MESSAGE" });
    a.close();
    viewer.close();
  });

  it("refuses ids that name a built-in property, and other projects keep working", async () => {
    const other = await forWorkspace(
      createDb(env.DB as unknown as D1Binding),
      workspaceId,
    ).projects.create({
      name: "Other",
      framework: "nextjs",
      templateId: "landing",
      createdBy: "owner",
    });
    const a = await Client.connect(await token());
    const b = await Client.connect(await token({ pid: other.id }), other.id);
    const before = canonical(a.doc());
    const { settings } = a.doc();
    for (const [i, componentId] of ["constructor", "toString", "__proto__"].entries()) {
      a.send({
        t: "tx",
        id: `tx-builtin-${i}`,
        ops: [{ op: "updateComponent", componentId, fields: { variants: {} } }],
      });
      expect(await a.next((m) => m.t === "reject" || m.t === "update")).toMatchObject({
        t: "reject",
        error: { code: "NOT_FOUND" },
      });
    }
    // Both rooms run in one process: neither may be affected.
    for (const client of [a, b]) {
      client.send({
        t: "tx",
        id: "tx-after-0001",
        ops: [{ op: "setSettings", settings: { lang: "it" } }],
      });
      expect(await client.next((m) => m.t === "reject" || m.t === "update")).toMatchObject({
        t: "update",
        txId: "tx-after-0001",
      });
    }
    a.send({ t: "tx", id: "tx-back-00001", ops: [{ op: "setSettings", settings }] });
    await a.next((m) => m.t === "update" && m.txId === "tx-back-00001");
    expect(canonical(a.doc())).toBe(before);
    a.close();
    b.close();
  });

  it("relays comment notifications to the other people in the project only (P8-1)", async () => {
    const a = await Client.connect(await token());
    const viewer = await Client.connect(await token({ sub: "viewer", role: "viewer" }));
    viewer.send({ t: "notify", topic: "comments" });
    expect(await a.next((m) => m.t === "notify")).toEqual({
      t: "notify",
      topic: "comments",
      by: "viewer",
    });
    // Clients can't announce history; that topic is the room's own.
    a.send({ t: "notify", topic: "history" });
    expect(await a.next((m) => m.t === "error")).toMatchObject({ code: "BAD_MESSAGE" });
    a.close();
    viewer.close();
  });

  it("syncs only what a reconnecting client is missing", async () => {
    const a = await Client.connect(await token());
    const vv = toBase64(a.loro.oplogVersion().encode());
    const known = canonical(a.doc());
    a.close();
    const b = await Client.connect(await token());
    b.send({ t: "tx", id: "tx-gap-00001", ops: [{ op: "setSettings", settings: { lang: "es" } }] });
    await b.next((m) => m.t === "update" && m.txId === "tx-gap-00001");
    b.close();

    // A reconnects with its old replica and asks only for changes after its version.
    const c = await Client.connect(await token());
    const replica = new LoroDoc();
    replica.import(fromBase64(toBase64(c.loro.export({ mode: "snapshot" }))));
    expect(canonical(loroToDocument(replica))).not.toBe(known);
    c.send({ t: "sync", vv });
    const delta = (await c.next((m) => m.t === "update" && !m.txId)) as { data: string };
    expect(fromBase64(delta.data).byteLength).toBeLessThan(
      c.loro.export({ mode: "snapshot" }).byteLength,
    );
    c.close();
  });
});

describe("persistence", () => {
  it("stores snapshot + updates, compacts to R2 and records revisions in D1", async () => {
    const storage = await server
      .getWorker()
      .getDurableObjectStorage("PROJECT_ROOM", { name: projectId });
    const a = await Client.connect(await token());
    for (let i = 0; i < 4; i++) {
      a.send({
        t: "tx",
        id: `tx-persist-${i}`,
        ops: [{ op: "setSettings", settings: { lang: i % 2 ? "en" : "it" } }],
      });
      await a.next((m) => m.t === "update" && m.txId === `tx-persist-${i}`);
    }

    // The room's stored snapshot plus updates rebuild exactly the document clients have.
    const [snapshot] = await storage.exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot");
    const updates = await storage.exec<{ data: ArrayBuffer }>(
      "SELECT data FROM updates ORDER BY seq",
    );
    const rebuilt = new LoroDoc();
    rebuilt.import(new Uint8Array((snapshot as { data: ArrayBuffer }).data));
    for (const u of updates) rebuilt.import(new Uint8Array(u.data));
    expect(canonical(loroToDocument(rebuilt))).toBe(canonical(a.doc()));
    // COMPACT_EVERY is 3 in this test, so pending updates never pile up past it.
    expect(updates.length).toBeLessThan(3);

    const objects = await env.FILES.list({
      prefix: `ws/${workspaceId}/projects/${projectId}/snapshots/`,
    });
    expect(objects.objects.length).toBeGreaterThan(0);
    const latest = objects.objects.at(-1);
    const r2Doc = new LoroDoc();
    r2Doc.import(
      new Uint8Array(
        await ((await env.FILES.get(latest?.key as string)) as R2ObjectBody).arrayBuffer(),
      ),
    );
    expect(loroToDocument(r2Doc).id).toBe(projectId);

    const revisions = await forWorkspace(
      createDb(env.DB as unknown as D1Binding),
      workspaceId,
    ).revisions.list(projectId);
    expect(revisions.length).toBeGreaterThan(0);
    expect(revisions[0]).toMatchObject({ authorKind: "user", projectId });
    expect(revisions[0]?.authorIds).toContain("owner");
    expect(revisions[0]?.frontiers.length).toBeGreaterThan(0);
    a.close();
  });
});

describe("history (P8-2)", () => {
  it("restores an old version as a new revision without touching history", async () => {
    const repos = forWorkspace(createDb(env.DB as unknown as D1Binding), workspaceId);
    const a = await Client.connect(await token());
    // Force a revision for the state we will come back to.
    a.send({
      t: "tx",
      id: "tx-hist-v0-1",
      ops: [{ op: "setSettings", settings: { lang: "nl" } }],
      label: "Version zero",
    });
    await a.next((m) => m.t === "update" && m.txId === "tx-hist-v0-1");
    await a.next((m) => m.t === "notify" && m.topic === "history");
    const v0 = a.doc();
    const [v0Row] = await repos.revisions.list(projectId, 1);
    expect(v0Row).toMatchObject({ summary: "Version zero", authorKind: "user", changeCount: 1 });

    // Later edits: a heading removed, more settings.
    const h1 = Object.values(v0.nodes).find((n) => n.tag === "h1")?.id as string;
    a.send({ t: "tx", id: "tx-hist-later1", ops: [{ op: "deleteNode", nodeId: h1 }] });
    await a.next((m) => m.t === "update" && m.txId === "tx-hist-later1");
    a.send({
      t: "tx",
      id: "tx-hist-later2",
      ops: [{ op: "setSettings", settings: { lang: "sv" } }],
    });
    await a.next((m) => m.t === "update" && m.txId === "tx-hist-later2");
    const beforeRestore = await repos.revisions.list(projectId, 500);

    // Restore = an ordinary, labelled transaction of ops computed from the two documents.
    a.send({
      t: "tx",
      id: "tx-hist-restore",
      ops: diffOps(a.doc(), v0),
      label: "Restored “Version zero”",
    });
    await a.next((m) => m.t === "update" && m.txId === "tx-hist-restore");
    expect(canonical(a.doc())).toBe(canonical(v0));

    const after = await repos.revisions.list(projectId, 500);
    // The pending later edits got their own revision, then the restore its own.
    expect(after.length).toBe(beforeRestore.length + 2);
    expect(after[0]).toMatchObject({ summary: "Restored “Version zero”", authorKind: "user" });
    expect(after[1]?.summary).toBe("Deleted 1 layer, changed 1 setting");
    // Nothing older was removed or changed.
    for (const old of beforeRestore) expect(after).toContainEqual(old);
    // The old revision's snapshot is still there and still opens as it was.
    const obj = (await env.FILES.get(`ws/${workspaceId}/${v0Row?.snapshotKey}`)) as R2ObjectBody;
    const old = new LoroDoc();
    old.import(new Uint8Array(await obj.arrayBuffer()));
    expect(canonical(loroToDocument(old))).toBe(canonical(v0));
    // The version with the deleted heading is in history too.
    const deleted = after[1];
    const del = new LoroDoc();
    del.import(
      new Uint8Array(
        await (
          (await env.FILES.get(`ws/${workspaceId}/${deleted?.snapshotKey}`)) as R2ObjectBody
        ).arrayBuffer(),
      ),
    );
    expect(loroToDocument(del).nodes[h1]).toBeUndefined();
    a.close();
  });

  it("checkpoints the current state for naming (P8-3)", async () => {
    const repos = forWorkspace(createDb(env.DB as unknown as D1Binding), workspaceId);
    const a = await Client.connect(await token());
    a.send({
      t: "tx",
      id: "tx-ckpt-00001",
      ops: [{ op: "setSettings", settings: { lang: "pl" } }],
    });
    await a.next((m) => m.t === "update" && m.txId === "tx-ckpt-00001");
    a.send({ t: "checkpoint", id: "ckpt-0000001" });
    const first = await a.next((m) => m.t === "checkpoint");
    const [latest] = await repos.revisions.list(projectId, 1);
    expect(first).toEqual({ t: "checkpoint", id: "ckpt-0000001", revisionId: latest?.id });
    expect(latest?.summary).toBe("Changed 1 setting");
    // Nothing changed since: the same revision, no new row.
    a.send({ t: "checkpoint", id: "ckpt-0000002" });
    expect(await a.next((m) => m.t === "checkpoint")).toMatchObject({ revisionId: latest?.id });
    expect((await repos.revisions.list(projectId, 1))[0]?.id).toBe(latest?.id);
    const viewer = await Client.connect(await token({ sub: "viewer", role: "viewer" }));
    viewer.send({ t: "checkpoint", id: "ckpt-0000003" });
    expect(await viewer.next((m) => m.t === "checkpoint")).toMatchObject({ revisionId: null });
    a.close();
    viewer.close();
  });

  it("a checkpoint on an untouched project records a starting point by that person", async () => {
    const db = createDb(env.DB as unknown as D1Binding);
    const fresh = await forWorkspace(db, workspaceId).projects.create({
      name: "Fresh",
      framework: "nextjs",
      templateId: "landing",
      createdBy: "owner",
    });
    const url = new URL(`/rooms/${fresh.id}`, baseUrl);
    url.protocol = "ws:";
    const ws = new WebSocket(url.toString(), [ROOM_PROTOCOL, await token({ pid: fresh.id })]);
    const inbox: RoomServerMessage[] = [];
    ws.addEventListener("message", (e) => inbox.push(JSON.parse(String(e.data))));
    await new Promise<void>((resolve) => ws.addEventListener("open", () => resolve()));
    ws.send(JSON.stringify({ t: "checkpoint", id: "ckpt-fresh-01" }));
    for (let i = 0; i < 100 && !inbox.some((m) => m.t === "checkpoint"); i++)
      await new Promise((r) => setTimeout(r, 50));
    const reply = inbox.find((m) => m.t === "checkpoint");
    const [row] = await forWorkspace(db, workspaceId).revisions.list(fresh.id, 5);
    expect(reply).toMatchObject({ revisionId: row?.id });
    expect(row).toMatchObject({
      authorKind: "user",
      authorIds: ["owner"],
      summary: "Starting point",
      changeCount: 0,
    });
    ws.close();
  });
  it("purge deletes the room, and a deleted or unknown project can't seed one (T12)", async () => {
    const db = createDb(env.DB as unknown as D1Binding);
    const doomed = await forWorkspace(db, workspaceId).projects.create({
      name: "Doomed",
      framework: "nextjs",
      templateId: "landing",
      createdBy: "owner",
    });
    const stub = (
      env as unknown as { PROJECT_ROOM: DurableObjectNamespace }
    ).PROJECT_ROOM.getByName(doomed.id) as unknown as {
      purge(): Promise<void>;
      agentDocument(c: unknown): Promise<unknown>;
      exportDocument(c: unknown): Promise<unknown>;
    };
    const roomClaims = { v: 1, iat: 0, exp: 0, ...claims({ pid: doomed.id }) };
    // The export reads a room without opening it: null until it has been opened once.
    expect(await stub.exportDocument(roomClaims)).toBeNull();
    expect(await stub.agentDocument(roomClaims)).toMatchObject({ id: doomed.id });
    expect(await stub.exportDocument(roomClaims)).toMatchObject({ id: doomed.id });
    // purge() also closes open sockets (code 4404). Not exercised here: once the server closes
    // a socket, the test runner's WebSocket client stops its event loop in this harness.
    await stub.purge();
    // A token issued before the deletion can't bring the room back.
    const protocols = `${ROOM_PROTOCOL}, ${await token({ pid: doomed.id })}`;
    expect(await upgrade(`/rooms/${doomed.id}`, protocols)).toBe(404);
    await expect(stub.agentDocument(roomClaims)).rejects.toThrow();
    expect(await stub.exportDocument(roomClaims)).toBeNull();

    // A room that never opened seeds itself only for a project that exists.
    const ghost = "0199a0b2-7c3d-7e4f-8a5b-6c7d8e9f0bad";
    expect(
      await upgrade(`/rooms/${ghost}`, `${ROOM_PROTOCOL}, ${await token({ pid: ghost })}`),
    ).toBe(404);
  });
});
