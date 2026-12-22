/**
 * P7-12 end to end in a local workerd: an MCP client asks `prepare_image_upload` for a URL, the
 * app's upload handler (`receiveMcpUpload`, the code behind `/api/uploads/mcp/<token>`) takes
 * the bytes with the real D1 and ProjectRoom, and the client then finds the image in
 * `list_assets` and places it with `insert_nodes`. Files go to an in-memory R2 stand-in.
 * P7-14's `add_svg` makes the same upload from the MCP worker, over HTTP to the stand-in app here.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createDb, type D1Binding, forWorkspace, uuidv7, workspacesRepo } from "@zerocanvas/db";
import { insertTestUser } from "@zerocanvas/db/testing";
import type { ProjectDocument } from "@zerocanvas/model";
import { signMcpConsentGrant, verifyMcpConsentRequest } from "@zerocanvas/protocol";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "wrangler";

vi.mock("server-only", () => ({}));
vi.mock("./api", () => ({
  ApiFailure: class ApiFailure extends Error {
    constructor(
      readonly code: string,
      message: string,
      readonly status: number,
      readonly details?: Record<string, unknown>,
    ) {
      super(message);
    }
  },
  notFound: () => Object.assign(new Error("Not found"), { code: "NOT_FOUND", status: 404 }),
}));

const { receiveMcpUpload } = await import("./mcp-uploads.ts");
type Deps = Parameters<typeof receiveMcpUpload>[0];

const SECRET = "integration-test-room-secret-0123456789abcdef";
const MCP = "http://127.0.0.1:8789";
/** The app as the MCP worker reaches it: the upload route, answering as `route.ts` does. */
const appServer = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const token = (req.url ?? "").split("/api/uploads/mcp/")[1] ?? "";
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (appDown) return void reply(502, "bad gateway");
  try {
    reply(201, await receiveMcpUpload(deps, token, put(Buffer.concat(chunks))));
  } catch (e) {
    const { code, message, status } = e as { code: string; message: string; status?: number };
    reply(status ?? 500, { error: { code, message } });
  }
});
let appDown = false;
await new Promise<void>((done) => appServer.listen(0, "127.0.0.1", done));
const APP = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
const REDIRECT = "http://localhost:9999/callback";
const MB = 1024 * 1024;

const server = createTestHarness({
  root: join(import.meta.dirname, "..", "..", "..", "..", "..", "workers"),
  workers: [
    {
      configPath: "mcp/wrangler.jsonc",
      secrets: { ROOM_TOKEN_SECRET: SECRET },
      vars: { ZEROCANVAS_MCP_URL: MCP, ZEROCANVAS_APP_URL: APP },
    },
    { configPath: "agent/wrangler.jsonc", secrets: { ROOM_TOKEN_SECRET: SECRET } },
    { configPath: "realtime/wrangler.jsonc", secrets: { ROOM_TOKEN_SECRET: SECRET } },
  ],
});

/** R2 as `storeFile` uses it. */
const files = new Map<string, Uint8Array>();
const FILES = {
  head: async (k: string) => (files.has(k) ? {} : null),
  put: async (k: string, v: Uint8Array) => void files.set(k, v),
  delete: async (k: string) => void files.delete(k),
};

let db: ReturnType<typeof createDb>;
let deps: Deps;
let rooms: DurableObjectNamespace;
const ids = { ws: "", x: "" };
let writer = "";

beforeAll(async () => {
  await server.listen();
  const worker = server.getWorker();
  await worker.applyD1Migrations("DB");
  const env = (await worker.getEnv()) as { DB: unknown };
  const d1 = env.DB as unknown as D1Binding;
  db = createDb(d1);
  await insertTestUser(d1, { id: "alice", email: "alice@example.com" });
  ids.ws = (await workspacesRepo(db).ensurePersonal({ userId: "alice", name: "Alice" })).id;
  ids.x = (
    await forWorkspace(db, ids.ws).projects.create({
      name: "X",
      framework: "nextjs",
      templateId: "landing",
      createdBy: "alice",
    })
  ).id;
  rooms = (
    (await server.getWorker("zerocanvas-agent-dev").getEnv()) as unknown as {
      PROJECT_ROOM: DurableObjectNamespace;
    }
  ).PROJECT_ROOM;
  deps = {
    server: { env: { FILES } as unknown as CloudflareEnv, db },
    secret: SECRET,
    room: (pid) => rooms.getByName(pid) as unknown as ReturnType<Deps["room"]>,
    newId: () => uuidv7(),
  };
  writer = await connect(["read", "write"]);
}, 180_000);

afterAll(async () => {
  await server.close();
  await new Promise((done) => appServer.close(done));
});

const b64u = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

async function register(): Promise<string> {
  const reg = await server.fetch(`${MCP}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude Code",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  return ((await reg.json()) as { client_id: string }).client_id;
}

/** One registered client (Free allows one per workspace); each connect is a new grant. */
let clientId = "";

/** Runs the authorization code flow, signing consent as the app does. */
async function connect(scopes: ("read" | "write")[]): Promise<string> {
  clientId ||= await register();
  const client_id = clientId;
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
  const authUrl = new URL(`${MCP}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope: scopes.join(" "),
    state: "s",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${MCP}/mcp`,
  }))
    authUrl.searchParams.set(k, v);
  const auth = await server.fetch(authUrl.toString(), { redirect: "manual" });
  const consent = new URL(auth.headers.get("location") ?? "");
  const request = await verifyMcpConsentRequest(consent.searchParams.get("request") ?? "", SECRET);
  const cookie = (auth.headers.getSetCookie?.() ?? [auth.headers.get("set-cookie") ?? ""])
    .map((c) => c.split(";")[0])
    .join("; ");
  const grant = await signMcpConsentGrant(
    {
      allow: true,
      rid: request?.rid as string,
      sub: "alice",
      ws: ids.ws,
      projects: [ids.x],
      scopes,
    },
    SECRET,
  );
  const cb = await server.fetch(`${MCP}/authorize/callback?grant=${encodeURIComponent(grant)}`, {
    headers: { cookie },
    redirect: "manual",
  });
  const back = new URL(cb.headers.get("location") ?? "");
  const token = await server.fetch(`${MCP}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: back.searchParams.get("code") ?? "",
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${MCP}/mcp`,
    }),
  });
  expect(token.status, await token.clone().text()).toBe(200);
  return ((await token.json()) as { access_token: string }).access_token;
}

let rpcId = 0;
async function call(token: string, name: string, args: Record<string, unknown>) {
  const res = await server.fetch(`${MCP}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++rpcId,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  const json = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "");
  const result = (JSON.parse(json) as { result?: unknown }).result as {
    content: { text?: string }[];
    isError?: boolean;
  };
  return { text: result.content.map((c) => c.text ?? "").join("\n"), isError: !!result.isError };
}

async function roomDoc(): Promise<ProjectDocument> {
  const stub = rooms.getByName(ids.x) as unknown as {
    agentDocument(c: unknown): Promise<ProjectDocument>;
  };
  return stub.agentDocument({
    v: 1,
    sub: "alice",
    ws: ids.ws,
    pid: ids.x,
    role: "owner",
    plan: "free",
    framework: "nextjs",
    templateId: "landing",
    iat: 0,
    exp: 0,
  });
}

/** Asks for an upload URL; returns its token. */
async function prepare(fileName: string, bytes: number): Promise<{ token: string; text: string }> {
  const out = await call(writer, "prepare_image_upload", { projectId: ids.x, fileName, bytes });
  expect(out, out.text).toMatchObject({ isError: false });
  const url = out.text.match(/\/api\/uploads\/mcp\/([A-Za-z0-9_.-]+)/);
  expect(url?.[1]).toBeTruthy();
  return { token: url?.[1] as string, text: out.text };
}

const put = (body: Uint8Array | string, method = "PUT") =>
  new Request("http://app.test/api/uploads/mcp/t", { method, body: body as BodyInit });

/** A valid 1×1 PNG. */
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

describe("prepare_image_upload (P7-12)", () => {
  it("tells the agent exactly how to send the file", async () => {
    const { text } = await prepare("dot.png", PNG.byteLength);
    expect(text).toContain("PUT");
    expect(text).toContain("at most 5 MB");
    expect(text).toMatch(/one use, expires \d{4}-\d\d-\d\dT/);
    expect(text).toContain("--data-binary");
  });

  it("accepts a PNG once; it is then in list_assets and insert_nodes places it", async () => {
    const { token } = await prepare("dot.png", PNG.byteLength);
    const { asset, removed } = await receiveMcpUpload(deps, token, put(PNG));
    expect(removed).toEqual([]);
    expect(asset).toMatchObject({ name: "dot.png", mime: "image/png", width: 1, height: 1 });
    expect((await roomDoc()).assets[asset.id]).toMatchObject({ key: asset.key });

    const listed = await call(writer, "list_assets", { projectId: ids.x });
    expect(listed.text).toContain(`[${asset.id}] "dot.png" image/png 1x1`);
    const body = (await roomDoc()).pages[0]?.root as string;
    const placed = await call(writer, "insert_nodes", {
      projectId: ids.x,
      parentId: body,
      jsx: `<Image id="mcp-dot" asset="${asset.id}" alt="A dot" />`,
    });
    expect(placed, placed.text).toMatchObject({ isError: false });
    expect((await roomDoc()).nodes["mcp-dot"]).toMatchObject({ type: "image", assetId: asset.id });

    // One use: a replay (or a second, parallel request) is refused.
    await expect(receiveMcpUpload(deps, token, put(PNG, "POST"))).rejects.toMatchObject({
      code: "UPLOAD_USED",
      status: 410,
    });

    const audit = await forWorkspace(db, ids.ws).audit.list();
    expect(
      audit.find(
        (a) => a.action === "mcp.write" && JSON.stringify(a.meta).includes("prepare_image_upload"),
      ),
    ).toBeTruthy();
    expect(audit.find((a) => a.action === "mcp.upload")).toMatchObject({
      targetId: ids.x,
      actorUserId: "alice",
    });
  });

  it("refuses a file that isn't the image its name says, and a malicious SVG", async () => {
    const before = Object.keys((await roomDoc()).assets).length;
    const html = await prepare("cat.png", 40);
    await expect(
      receiveMcpUpload(deps, html.token, put("<html><script>alert(1)</script></html>")),
    ).rejects.toMatchObject({ code: "UPLOAD_REJECTED", status: 415 });

    const xxe = await prepare("logo.svg", 200);
    await expect(
      receiveMcpUpload(
        deps,
        xxe.token,
        put(
          '<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">&x;</svg>',
        ),
      ),
    ).rejects.toMatchObject({ code: "UPLOAD_REJECTED", status: 415 });
    expect(Object.keys((await roomDoc()).assets)).toHaveLength(before);

    // Script and handlers are stripped from an SVG that is otherwise fine.
    const svg = await prepare("icon.svg", 200);
    const { asset, removed } = await receiveMcpUpload(
      deps,
      svg.token,
      put(
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="alert(1)"><script>alert(2)</script><rect width="10" height="10"/></svg>',
      ),
    );
    const stored = new TextDecoder().decode(files.get(`ws/${ids.ws}/${asset.key}`));
    expect(removed).toEqual(["event handlers", "<script>"]);
    expect(stored).toContain("<rect");
    expect(stored).not.toMatch(/script|onload/i);
  });

  it("keeps to the plan: a larger file gets no URL, and a larger body is cut off", async () => {
    const big = await call(writer, "prepare_image_upload", {
      projectId: ids.x,
      fileName: "big.png",
      bytes: 6 * MB,
    });
    expect(big.isError).toBe(true);
    expect(big.text).toContain("allows files up to 5 MB");

    // The agent understated the size: the body is refused past the plan's 5 MB.
    const { token } = await prepare("liar.png", PNG.byteLength);
    const huge = new Uint8Array(5 * MB + 1);
    huge.set(PNG);
    await expect(receiveMcpUpload(deps, token, put(huge))).rejects.toMatchObject({
      code: "LIMIT_REACHED",
      status: 413,
    });
  });

  it("refuses an expired or forged URL", async () => {
    const { token } = await prepare("late.png", PNG.byteLength);
    const later = { ...deps, now: () => Date.now() + 5 * 60_000 + 1000 };
    await expect(receiveMcpUpload(later, token, put(PNG))).rejects.toMatchObject({
      code: "UPLOAD_EXPIRED",
      status: 410,
    });
    const [body] = token.split(".");
    await expect(receiveMcpUpload(deps, `${body}.AAAA`, put(PNG))).rejects.toMatchObject({
      code: "UPLOAD_REJECTED",
      status: 403,
    });
  });

  it("isn't offered to a read-only connection", async () => {
    const reader = await connect(["read"]);
    const out = await call(reader, "prepare_image_upload", {
      projectId: ids.x,
      fileName: "dot.png",
      bytes: 10,
    });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("read-only");
  });
});

describe("add_svg (P7-14)", () => {
  // Connecting read-only above replaced this client's grant, and its token with it.
  beforeAll(async () => {
    writer = await connect(["read", "write"]);
  });

  const addSvg = (svg: string, name = "Logo mark", token = writer) =>
    call(token, "add_svg", { projectId: ids.x, name, svg });
  const count = async () => Object.keys((await roomDoc()).assets).length;

  it("saves the agent's markup as a sanitized asset that insert_nodes can place", async () => {
    const out = await addSvg(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 12" onload="alert(1)"><script>alert(2)</script><path d="M0 0h24v12z" fill="#4f46e5"/></svg>',
    );
    expect(out, out.text).toMatchObject({ isError: false });
    const id = /asset="([^"]+)"/.exec(out.text)?.[1] as string;
    const asset = (await roomDoc()).assets[id];
    expect(asset).toMatchObject({
      name: "Logo mark.svg",
      mime: "image/svg+xml",
      width: 24,
      height: 12,
    });
    const stored = new TextDecoder().decode(files.get(`ws/${ids.ws}/${asset?.key}`));
    expect(stored).toContain("<path");
    expect(stored).not.toMatch(/script|onload/i);
    expect(out.text).toContain("Removed for safety: event handlers, <script>.");
    // The upload link behind it is the worker's own and never shown.
    expect(out.text).not.toContain("/api/uploads/");

    const placed = await call(writer, "insert_nodes", {
      projectId: ids.x,
      parentId: (await roomDoc()).pages[0]?.root,
      jsx: `<Image id="mcp-logo" asset="${id}" alt="Logo" />`,
    });
    expect(placed, placed.text).toMatchObject({ isError: false });

    const audit = await forWorkspace(db, ids.ws).audit.list();
    const entry = audit.find((a) => JSON.stringify(a.meta).includes('"add_svg"'));
    expect(entry).toMatchObject({ action: "mcp.write", targetId: ids.x });
    // SECURITY: what the agent wrote isn't logged.
    expect(JSON.stringify(entry?.meta)).not.toContain("<svg");
  });

  it("mentions removals only when there are some, and keeps the list short", async () => {
    const clean = await addSvg('<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>', "Clean");
    expect(clean, clean.text).toMatchObject({ isError: false });
    expect(clean.text).not.toContain("Removed");

    // Names come from the file, so a long or crowded one can't flood the reply.
    const attrs = Array.from({ length: 30 }, (_, i) => `data-${i}="x"`).join(" ");
    const noisy = await addSvg(
      `<svg viewBox="0 0 1 1" ${"z".repeat(5000)}="1" ${attrs}><path d="M0 0"/></svg>`,
      "Noisy",
    );
    expect(noisy, noisy.text).toMatchObject({ isError: false });
    expect(noisy.text).toContain("and 11 more");
    expect(noisy.text.length).toBeLessThan(1000);
  });

  it("says why markup is refused, and adds nothing", async () => {
    const before = await count();
    for (const markup of [
      "<div>hello</div>",
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg width="1" height="1">&x;</svg>',
    ]) {
      const out = await addSvg(markup);
      expect(out.isError).toBe(true);
      expect(out.text).toContain("Start with <svg");
    }
    // Past the tool's own check, the app's sanitizer has the last word.
    const nested = await addSvg('<svg viewBox="0 0 1 1"><!ENTITY x "y"></svg>');
    expect(nested.isError).toBe(true);
    expect(nested.text).toContain("DOCTYPE or entities");
    expect(await count()).toBe(before);
  });

  it("reports an unreachable app instead of failing the call", async () => {
    appDown = true;
    try {
      const out = await addSvg('<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>');
      expect(out).toMatchObject({ isError: true });
      expect(out.text).toContain("Try again");
    } finally {
      appDown = false;
    }
  });

  it("isn't offered to a read-only connection", async () => {
    const reader = await connect(["read"]);
    const out = await addSvg("<svg/>", "x", reader);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("read-only");
  });
});

describe("get_preview_link (P7-14)", () => {
  it("links to the project's Preview in the app, for read-only connections too", async () => {
    const reader = await connect(["read"]);
    const out = await call(reader, "get_preview_link", { projectId: ids.x });
    expect(out, out.text).toMatchObject({ isError: false });
    const page = (await roomDoc()).pages[0]?.id;
    expect(out.text).toContain(`${APP}/p/${ids.x}?preview=${page}`);
  });
});
