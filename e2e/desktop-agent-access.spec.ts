/**
 * P11-23: in the desktop app, local agents connect to the open project without the approval page
 * and use its tools without asking. The real local runtime runs here, with a stand-in for the
 * agent; the page gets the same bridge the desktop shell gives it. Every other MCP client still
 * goes through the approval page (`mcp-consent.spec.ts`).
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type APIRequestContext, expect, type Page, test } from "@playwright/test";
import { ZeroCanvasMcpManager } from "../apps/desktop-server/src/mcp/oauth.ts";
import { createFakeAcpCli } from "../apps/desktop-server/src/providers/fake-acp-cli.fixture.ts";
import { ProviderRegistry } from "../apps/desktop-server/src/providers/registry.ts";
import { createDesktopServer } from "../apps/desktop-server/src/server.ts";
import { openNewProject } from "./helpers.ts";

const MCP = process.env.ZEROCANVAS_E2E_MCP_URL ?? "http://127.0.0.1:8789";

// The desktop shell lets the page reach the local runtime; a plain browser's CSP doesn't.
test.use({ bypassCSP: true });

async function startRuntime(page: Page, origin: string, mcpManager?: ZeroCanvasMcpManager) {
  const dir = mkdtempSync(join(tmpdir(), "zc-e2e-desktop-"));
  const cli = createFakeAcpCli({ httpMcp: true });
  const token = randomBytes(24).toString("hex");
  const server = await createDesktopServer({
    token,
    allowedOrigins: origin,
    ...(mcpManager ? { mcpManager } : {}),
    workspacesDir: join(dir, "workspaces"),
    registry: new ProviderRegistry({
      providerConfigs: { antigravity: { binaryPath: cli.binaryPath, env: cli.env } },
    }),
  });
  await server.registry.refreshAll();
  await page.addInitScript(
    (info) => {
      (window as unknown as Record<string, unknown>).zerocanvasDesktop = {
        version: 1,
        getRuntimeConfig: async () => info,
      };
    },
    { version: 1, httpUrl: server.httpUrl, wsUrl: server.wsUrl, token, appOrigin: origin },
  );
  const close = async () => {
    await server.close();
    for (const path of [dir, cli.dir])
      rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { server, close };
}

/** A consent request the way any MCP client gets one. */
async function consentRequest(request: APIRequestContext, redirectUri: string): Promise<string> {
  const reg = await request.post(`${MCP}/oauth/register`, {
    data: {
      client_name: "Claude Code",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
    },
  });
  const { client_id } = (await reg.json()) as { client_id: string };
  const res = await request.get(`${MCP}/authorize`, {
    params: {
      response_type: "code",
      client_id,
      redirect_uri: redirectUri,
      scope: "read write",
      state: "e2e",
      code_challenge: createHash("sha256").update("v".repeat(64)).digest("base64url"),
      code_challenge_method: "S256",
    },
    maxRedirects: 0,
  });
  return new URL(res.headers().location ?? "").searchParams.get("request") ?? "";
}

test("local agents connect to each opened project by themselves and use its tools", async ({
  page,
  context,
}) => {
  // Opens the editor four times, which takes a while on a cold dev server.
  test.setTimeout(180_000);
  const first = await openNewProject(page, context, { name: "First", templateId: "landing" });
  const origin = new URL(page.url()).origin;
  // The local runtime's CORS rules refuse the extra header that gives each test its own IP.
  await context.setExtraHTTPHeaders({});
  const { server, close } = await startRuntime(page, origin);
  const popups: string[] = [];
  context.on("page", (p) => popups.push(p.url()));
  const status = page.getByTestId("desktop-mcp-status");
  const openAgents = async (projectId: string) => {
    await page.goto(`/p/${projectId}`);
    await expect(page.getByTestId("sync-status")).toHaveText("Online");
    await page.getByRole("tab", { name: "Agents" }).click();
  };
  try {
    await openAgents(first);
    await expect(status).toContainText("ZeroCanvas MCP connected");
    await page.screenshot({ path: "test-results/mcp/desktop-connected.png" });

    // A second project too, although the Free plan allows one connected client.
    const created = await context.request.post("/api/projects", {
      data: { name: "Second", framework: "nextjs", templateId: "landing" },
      headers: { origin },
    });
    const second = ((await created.json()) as { project: { id: string } }).project.id;
    await openAgents(second);
    await expect(status).toContainText("ZeroCanvas MCP connected");
    expect(server.mcpManager.getStatus(first).connected).toBe(true);
    const listed = await context.request.get("/api/mcp/connections");
    const { connections } = (await listed.json()) as {
      connections: { client: string; scopes: string[] }[];
    };
    expect(connections).toHaveLength(2);
    expect(JSON.stringify(connections)).toContain("First");
    expect(JSON.stringify(connections)).toContain("Second");
    expect(connections[0]?.scopes).toEqual(["read", "write"]);

    // Project tools run; anything else still asks.
    const send = async (serverName: string) => {
      const call = {
        toolCallId: "t1",
        name: "call_mcp_tool",
        title: "MCP Tool list_pages",
        kind: "execute",
        rawInput: { ServerName: serverName, ToolName: "list_pages", Arguments: {} },
      };
      const options = [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      await page
        .getByRole("textbox", { name: "Agent prompt" })
        .fill(`PERMISSION ${JSON.stringify({ toolCall: call, options })}`);
      await page.getByRole("button", { name: "Send", exact: true }).click();
    };
    await send("zerocanvas");
    await expect(page.getByText("Permission allow")).toBeVisible();
    await send("github");
    await expect(page.getByRole("button", { name: "Allow", exact: true })).toBeVisible();
    await page.screenshot({ path: "test-results/mcp/desktop-other-server-asks.png" });

    // Disconnecting lasts until the user connects again.
    server.mcpManager.disconnect(second);
    await openAgents(second);
    await expect(status).toContainText("disconnected from this project");
    await status.getByRole("button", { name: "Connect" }).click();
    await expect(status).toContainText("ZeroCanvas MCP connected");
    expect(popups).toEqual([]);
  } finally {
    await page.close();
    await close();
  }
});

test("a message gets through when saved access can't be renewed, or stays in the box", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const project = await openNewProject(page, context, { name: "Mine", templateId: "landing" });
  const origin = new URL(page.url()).origin;
  await context.setExtraHTTPHeaders({});
  let clock = Date.now();
  let failing: "nothing" | "renewal" | "everything" = "nothing";
  const mcpManager = new ZeroCanvasMcpManager({
    now: () => clock,
    retryDelaysMs: [0, 0],
    fetchImpl: async (input, init) => {
      const renewal = String(init?.body ?? "").includes("grant_type=refresh_token");
      if (failing === "everything") throw new TypeError("fetch failed");
      if (failing === "renewal" && renewal) return new Response("no", { status: 503 });
      return fetch(input, init);
    },
  });
  const { close } = await startRuntime(page, origin, mcpManager);
  const popups: string[] = [];
  context.on("page", (p) => popups.push(p.url()));
  const composer = page.getByTestId("desktop-agent-composer");
  const box = composer.getByRole("textbox", { name: "Agent prompt" });
  const sendButton = composer.getByRole("button", { name: "Send", exact: true });
  try {
    await page.goto(`/p/${project}`);
    await expect(page.getByTestId("sync-status")).toHaveText("Online");
    await page.getByRole("tab", { name: "Agents" }).click();
    await expect(page.getByTestId("desktop-mcp-status")).toContainText("ZeroCanvas MCP connected");

    // A new session: the app connects again by itself.
    clock += 2 * 3600_000;
    failing = "renewal";
    await box.fill("First message");
    await sendButton.click();
    await expect(composer.getByText("Done é.")).toBeVisible();
    await expect(box).toHaveValue("");

    // The same session later, with no connection at all: an accurate error, and nothing is lost.
    clock += 2 * 3600_000;
    failing = "everything";
    await box.fill("Second message: APPROVAL");
    await sendButton.click();
    await expect(composer.getByText("Couldn't reach ZeroCanvas")).toBeVisible();
    await expect(box).toHaveValue("Second message: APPROVAL");
    await page.screenshot({ path: "test-results/mcp/desktop-unreachable.png" });

    failing = "nothing";
    await sendButton.click();
    await expect(box).toHaveValue("");
    await expect(composer.getByRole("button", { name: "Allow", exact: true })).toBeVisible();
    await expect(composer.getByText("Couldn't reach ZeroCanvas")).toHaveCount(0);
    expect(popups).toEqual([]);
  } finally {
    await page.close();
    await close();
  }
});

test("only the signed-in app can approve, for its own project and this computer", async ({
  page,
  context,
  request,
  browser,
}) => {
  const projectId = await openNewProject(page, context, { name: "Mine", templateId: "landing" });
  const origin = new URL(page.url()).origin;
  const local = await consentRequest(request, "http://127.0.0.1:9/callback");
  const approve = (from: APIRequestContext, token: string, headers: Record<string, string>) =>
    from.post("/api/mcp/desktop-consent", { data: { request: token, projectId }, headers });

  // What an MCP client can do on its own: no session, or a page elsewhere using the user's.
  expect((await approve(request, local, { origin })).status()).toBe(401);
  expect((await approve(context.request, local, { origin: "https://evil.example" })).status()).toBe(
    403,
  );
  const remote = await consentRequest(request, "https://evil.example/callback");
  expect((await approve(context.request, remote, { origin })).status()).toBe(400);
  expect((await approve(context.request, "made-up", { origin })).status()).toBe(400);

  const stranger = await browser.newContext();
  await openNewProject(await stranger.newPage(), stranger, { name: "x", templateId: "landing" });
  expect((await approve(stranger.request, local, { origin })).status()).toBe(404);
  await stranger.close();

  expect((await approve(context.request, local, { origin })).status()).toBe(200);
});
