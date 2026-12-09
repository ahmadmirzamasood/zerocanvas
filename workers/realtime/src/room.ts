/**
 * ProjectRoom: one Durable Object per project (ARCHITECTURE §7).
 *
 * The room is authoritative. Clients send transactions of ops; the room validates them against
 * its document (`applyTransactionToLoro`: schema, references, plan limits), applies them to its
 * Loro doc and broadcasts the resulting Loro update to everyone. Clients never send Loro bytes.
 *
 * Storage (DO SQLite): the latest snapshot plus the updates since it, and recent transaction
 * ids for idempotent resends. Every `COMPACT_EVERY` updates, or 5 minutes after the first
 * change, the room compacts: it writes a fresh snapshot, copies it to R2 and records a revision
 * row in D1.
 */
import { DurableObject } from "cloudflare:workers";
import { PLANS } from "@zerocanvas/billing";
import { applyTransactionToLoro, documentToLoro, loroToDocument } from "@zerocanvas/crdt";
import { createDb, forWorkspace } from "@zerocanvas/db";
import { type ProjectDocument, templateDocument } from "@zerocanvas/model";
import { countOps, describeCounts, type OpCounts } from "@zerocanvas/ops";
import {
  fromBase64,
  ROOM_MAX_MESSAGE_BYTES,
  ROOM_PROTOCOL,
  type RoomClaims,
  type RoomServerMessage,
  roomClaimsSchema,
  roomClientMessageSchema,
  toBase64,
} from "@zerocanvas/protocol";
import { LoroDoc, VersionVector } from "loro-crdt";

/** Header the realtime worker sets after verifying the room token. Never trusted from clients. */
export const CLAIMS_HEADER = "x-zerocanvas-room-claims";

const DEFAULT_COMPACT_EVERY = 200;
const COMPACT_AFTER_MS = 5 * 60 * 1000;
const TX_ID_RETENTION_MS = 24 * 60 * 60 * 1000;

type Meta = {
  workspaceId: string;
  projectId: string;
  pendingChanges: number;
  pendingAuthors: string[];
  /** What the pending transactions did, for the revision summary (absent in older rooms). */
  pendingCounts?: OpCounts;
};

/** A transaction that becomes its own revision: an agent turn, an MCP write, a restore. */
type OwnRevision = { kind: "user" | "agent"; summary: string | null };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class ProjectRoom extends DurableObject<Env> {
  private loro: LoroDoc | null = null;
  private readonly sql: SqlStorage;
  /** Set by `purge()`: this instance's storage is gone and it must not seed itself again. */
  private purged = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS snapshot (id INTEGER PRIMARY KEY CHECK (id = 1), data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS updates (seq INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS txs (id TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
  }

  override async fetch(request: Request): Promise<Response> {
    const parsed = roomClaimsSchema.safeParse(
      JSON.parse(request.headers.get(CLAIMS_HEADER) ?? "null"),
    );
    if (!parsed.success) return new Response("Missing room claims", { status: 400 });
    const claims = parsed.data;
    // After purge() the tables are gone too: answer before reading any of them.
    if (this.purged) return new Response("Project not found", { status: 404 });
    const meta = this.meta();
    if (meta && (meta.projectId !== claims.pid || meta.workspaceId !== claims.ws)) {
      return new Response("This token is for another project", { status: 403 });
    }
    if (!(await this.exists(claims))) return new Response("Project not found", { status: 404 });
    this.load(claims);

    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(claims);
    this.send(server, { t: "hello", projectId: claims.pid, role: claims.role });
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": ROOM_PROTOCOL },
    });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const claims = ws.deserializeAttachment() as RoomClaims;
    const size = typeof message === "string" ? message.length : message.byteLength;
    if (size > ROOM_MAX_MESSAGE_BYTES) {
      return this.send(ws, { t: "error", code: "TOO_LARGE", message: "Message is too large." });
    }
    let json: unknown;
    try {
      json = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "Expected JSON." });
    }
    const parsed = roomClientMessageSchema.safeParse(json);
    if (!parsed.success) {
      return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "Unknown message." });
    }
    const msg = parsed.data;

    if (msg.t === "sync") {
      let from: VersionVector | undefined;
      try {
        from = msg.vv ? VersionVector.decode(fromBase64(msg.vv)) : undefined;
      } catch {
        return this.send(ws, { t: "error", code: "BAD_MESSAGE", message: "Invalid version." });
      }
      const loro = this.load(claims);
      return this.send(ws, { t: "update", data: toBase64(loro.export({ mode: "update", from })) });
    }

    if (msg.t === "notify") {
      // Anyone in the project may comment, viewers too; tell everyone else to refetch.
      const out: RoomServerMessage = { t: "notify", topic: msg.topic, by: claims.sub };
      for (const peer of this.ctx.getWebSockets()) if (peer !== ws) this.send(peer, out);
      return;
    }

    if (msg.t === "checkpoint") {
      this.load(claims);
      const revisionId =
        claims.role === "viewer" ? null : await this.compact(undefined, { by: claims.sub });
      return this.send(ws, { t: "checkpoint", id: msg.id, revisionId });
    }

    if (claims.role === "viewer") {
      return this.send(ws, {
        t: "reject",
        id: msg.id,
        error: { code: "FORBIDDEN", message: "You can view this project but not edit it." },
      });
    }
    const result = await this.applyTx(
      claims,
      msg.id,
      msg.ops,
      claims.sub,
      msg.label ? { kind: "user", summary: clip(msg.label, 200) } : undefined,
    );
    if (!result.ok) return this.send(ws, { t: "reject", id: msg.id, error: result.error });
    if (result.duplicate) return this.send(ws, { t: "ack", id: msg.id });
  }

  /**
   * Agent access (P7-2). The tools Worker calls these over RPC for MCP clients after verifying
   * the user's room token; only ZeroCanvas workers hold the binding. The agent gets the same
   * rights as the user, on this project only.
   */
  async agentDocument(claims: RoomClaims): Promise<ProjectDocument> {
    if (!(await this.exists(claims))) throw new Error("Project not found");
    this.assertProject(claims);
    return loroToDocument(this.load(claims));
  }

  async agentTransaction(
    claims: RoomClaims,
    txId: string,
    ops: unknown[],
    /** What the turn was asked to do; shown in History. */
    summary?: string,
  ): Promise<{ ok: true } | { ok: false; error: { code: string; message: string } }> {
    if (!(await this.exists(claims))) {
      return { ok: false, error: { code: "NOT_FOUND", message: "This project was deleted." } };
    }
    this.assertProject(claims);
    if (claims.role === "viewer") {
      return {
        ok: false,
        error: { code: "FORBIDDEN", message: "Viewers can't edit this project." },
      };
    }
    // Each agent turn (and MCP write) is its own revision, so History shows it on its own.
    const result = await this.applyTx(claims, txId, ops, `agent:${claims.sub}`, {
      kind: "agent",
      summary: summary ? clip(summary, 200) : null,
    });
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }

  /**
   * Tells the open editors that comments changed (P7-11: an MCP client replied or resolved), as
   * a browser's `notify` message does. Never opens or seeds a room that isn't there.
   */
  async agentNotify(claims: RoomClaims, topic: "comments"): Promise<void> {
    if (this.purged || !this.meta()) return;
    this.assertProject(claims);
    const out: RoomServerMessage = { t: "notify", topic, by: claims.sub };
    for (const peer of this.ctx.getWebSockets()) this.send(peer, out);
  }

  /**
   * Data export (P10-5): the project's current document, or null for a room that never
   * opened (the project is still its template). Unlike `agentDocument` it never seeds a room.
   */
  async exportDocument(claims: RoomClaims): Promise<ProjectDocument | null> {
    if (this.purged || !this.meta()) return null;
    this.assertProject(claims);
    return loroToDocument(this.load(claims));
  }

  /**
   * Account deletion (P10-5, SECURITY T12): closes every socket and deletes all of this
   * room's storage. Only ZeroCanvas workers hold the binding; the web app calls it after
   * checking the caller owns the project, and before the project's D1 rows go.
   */
  async purge(): Promise<void> {
    this.purged = true;
    this.loro = null;
    const sockets = this.ctx.getWebSockets();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    for (const ws of sockets) {
      try {
        ws.close(4404, "This project was deleted");
      } catch {
        // Already closed.
      }
    }
  }

  /**
   * A room seeds itself from the template the first time it opens, so a fresh room checks
   * that its project still exists in D1. Otherwise a room token issued before an account was
   * deleted (valid for up to 5 minutes) could bring a purged room back.
   */
  private async exists(claims: RoomClaims): Promise<boolean> {
    if (this.purged) return false;
    if (this.meta()) return true;
    const project = await forWorkspace(createDb(this.env.DB), claims.ws).projects.get(claims.pid);
    return project !== null;
  }

  private assertProject(claims: RoomClaims) {
    const meta = this.meta();
    if (meta && (meta.projectId !== claims.pid || meta.workspaceId !== claims.ws)) {
      throw new Error("These claims are for another project");
    }
  }

  /** Validates and applies one transaction, persists it and broadcasts the update. */
  private async applyTx(
    claims: RoomClaims,
    id: string,
    ops: unknown[],
    author: string,
    own?: OwnRevision,
  ): Promise<
    { ok: true; duplicate: boolean } | { ok: false; error: { code: string; message: string } }
  > {
    const loro = this.load(claims);
    if (this.sql.exec("SELECT 1 FROM txs WHERE id = ?", id).toArray().length) {
      return { ok: true, duplicate: true };
    }
    // Changes before this one get their own revision first.
    if (own && (this.meta()?.pendingChanges ?? 0) > 0) await this.compact();
    const before = loro.oplogVersion();
    const result = applyTransactionToLoro(loro, ops, PLANS[claims.plan].limits, {
      origin: author,
      message: id,
    });
    if (!result.ok) return { ok: false, error: result.error };
    const update = loro.export({ mode: "update", from: before });
    this.sql.exec("INSERT INTO updates (data) VALUES (?)", update.buffer as ArrayBuffer);
    this.sql.exec("INSERT INTO txs (id, at) VALUES (?, ?)", id, Date.now());
    const meta = this.meta() as Meta;
    this.setMeta({
      ...meta,
      pendingChanges: meta.pendingChanges + 1,
      pendingAuthors: [...new Set([...meta.pendingAuthors, author])],
      pendingCounts: countOps(result.ops, { ...(meta.pendingCounts ?? {}) }),
    });
    const out: RoomServerMessage = {
      t: "update",
      data: toBase64(update),
      txId: id,
      by: claims.sub,
    };
    for (const peer of this.ctx.getWebSockets()) this.send(peer, out);

    if (own) await this.compact(own);
    else if (meta.pendingChanges + 1 >= this.compactEvery()) await this.compact();
    else if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + COMPACT_AFTER_MS);
    }
    return { ok: true, duplicate: false };
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // purge() closed it; echoing the client's reply would close it again, without end.
    if (this.purged) return;
    try {
      ws.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000, reason);
    } catch {
      // Already closed.
    }
  }

  override async alarm(): Promise<void> {
    if (this.purged) return;
    if ((this.meta()?.pendingChanges ?? 0) > 0) await this.compact();
  }

  /** Loads the Loro doc from storage, seeding it from the template the first time. */
  private load(claims: RoomClaims): LoroDoc {
    if (this.loro) return this.loro;
    const loro = new LoroDoc();
    const [snap] = this.sql
      .exec<{ data: ArrayBuffer }>("SELECT data FROM snapshot WHERE id = 1")
      .toArray();
    if (snap) {
      loro.import(new Uint8Array(snap.data));
      const updates = this.sql
        .exec<{ data: ArrayBuffer }>("SELECT data FROM updates ORDER BY seq")
        .toArray()
        .map((u) => new Uint8Array(u.data));
      if (updates.length) loro.importBatch(updates);
    } else {
      documentToLoro(
        loro,
        templateDocument(claims.templateId, { projectId: claims.pid, framework: claims.framework }),
        `seed:${claims.templateId}`,
      );
      this.writeSnapshot(loro);
      this.setMeta({
        workspaceId: claims.ws,
        projectId: claims.pid,
        pendingChanges: 0,
        pendingAuthors: [],
      });
    }
    this.loro = loro;
    return loro;
  }

  private writeSnapshot(loro: LoroDoc): Uint8Array {
    const snapshot = loro.export({ mode: "snapshot" });
    this.sql.exec(
      "INSERT INTO snapshot (id, data) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data",
      snapshot.buffer as ArrayBuffer,
    );
    this.sql.exec("DELETE FROM updates");
    return snapshot;
  }

  /** Folds pending updates into a snapshot, copies it to R2 and records a revision in D1. */
  /**
   * Returns the id of the revision that now holds the current state, or null. `force` (a
   * checkpoint) returns the latest revision when nothing is pending, and records one for an
   * untouched project that has none yet.
   */
  private async compact(own?: OwnRevision, force?: { by: string }): Promise<string | null> {
    const loro = this.loro;
    const meta = this.meta();
    if (!loro || !meta) return null;
    const repos = forWorkspace(createDb(this.env.DB), meta.workspaceId);
    if (meta.pendingChanges === 0) {
      if (!force) return null;
      try {
        const [latest] = await repos.revisions.list(meta.projectId, 1);
        if (latest) return latest.id;
      } catch {
        return null;
      }
    }
    const pendingAuthors = meta.pendingAuthors.length
      ? meta.pendingAuthors
      : force
        ? [force.by]
        : [];
    const agentOnly =
      pendingAuthors.length > 0 && pendingAuthors.every((a) => a.startsWith("agent:"));
    const kind = own?.kind ?? (agentOnly ? "agent" : "user");
    const summary =
      own?.summary ??
      describeCounts(meta.pendingCounts ?? {}) ??
      (meta.pendingChanges === 0 ? "Starting point" : null);
    // Revisions list the people; an agent acts for its user.
    const authorIds = [...new Set(pendingAuthors.map((a) => a.replace(/^agent:/, "")))];
    const now = Date.now();
    // Local state first: if R2 or D1 fail, nothing is lost and the next compaction retries.
    const snapshot = this.writeSnapshot(loro);
    this.sql.exec("DELETE FROM txs WHERE at < ?", now - TX_ID_RETENTION_MS);
    this.setMeta({ ...meta, pendingChanges: 0, pendingAuthors: [], pendingCounts: {} });
    await this.ctx.storage.deleteAlarm();

    const key = `projects/${meta.projectId}/snapshots/${now}.loro`;
    try {
      await this.env.FILES.put(`ws/${meta.workspaceId}/${key}`, snapshot);
      const row = await repos.revisions.record({
        projectId: meta.projectId,
        frontiers: loro.frontiers().map((f) => ({ peer: String(f.peer), counter: f.counter })),
        snapshotKey: key,
        authorKind: kind,
        authorIds,
        changeCount: meta.pendingChanges,
        summary,
        now: new Date(now),
      });
      const out: RoomServerMessage = { t: "notify", topic: "history" };
      for (const peer of this.ctx.getWebSockets()) this.send(peer, out);
      return row?.id ?? null;
    } catch (e) {
      console.error("ProjectRoom compaction: saving the snapshot or revision failed", {
        projectId: meta.projectId,
        error: e instanceof Error ? e.message : String(e),
      });
      return null;
    }
  }

  private compactEvery(): number {
    // Optional var, set only by tests to compact sooner.
    const n = Number((this.env as Env & { COMPACT_EVERY?: string }).COMPACT_EVERY);
    return Number.isInteger(n) && n > 0 ? n : DEFAULT_COMPACT_EVERY;
  }

  private meta(): Meta | null {
    const [row] = this.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'room'")
      .toArray();
    return row ? (JSON.parse(row.value) as Meta) : null;
  }

  private setMeta(meta: Meta) {
    this.sql.exec(
      "INSERT INTO meta (key, value) VALUES ('room', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      JSON.stringify(meta),
    );
  }

  private send(ws: WebSocket, msg: RoomServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // The socket closed; the client will resync when it reconnects.
    }
  }
}
