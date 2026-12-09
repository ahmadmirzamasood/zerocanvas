/**
 * P7-6: connecting an MCP client in a real browser. The client sends the user to the MCP
 * worker's /authorize; the user consents on the app (workspace, projects, read/write); the MCP
 * worker completes the authorization and the client gets a code it can exchange for a token,
 * then calls tools on exactly the projects the user picked.
 */
import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { openNewProject } from "./helpers";

const MCP = process.env.ZEROCANVAS_E2E_MCP_URL ?? "http://127.0.0.1:8789";
const REDIRECT = "http://127.0.0.1:9/mcp-callback";
const b64u = (b: Buffer) => b.toString("base64url");

test("an MCP client connects through consent and edits only the chosen project", async ({
  page,
  context,
  request,
}) => {
  const projectId = await openNewProject(page, context, {
    name: "Shared with MCP",
    templateId: "landing",
  });

  const reg = await request.post(`${MCP}/oauth/register`, {
    data: {
      client_name: "E2E MCP client",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  });
  expect(reg.status()).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = b64u(randomBytes(32));
  const challenge = b64u(createHash("sha256").update(verifier).digest());
  const auth = new URL(`${MCP}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    // Like Claude Code: it asks for the scopes the server advertises, only the required `read`.
    scope: "read",
    state: "e2e",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${MCP}/mcp`,
  }))
    auth.searchParams.set(k, v);

  await page.goto(auth.toString());
  await expect(page.getByRole("heading", { name: "Connect E2E MCP client" })).toBeVisible();
  await page.getByRole("checkbox", { name: /Shared with MCP/ }).check();
  // Write is still offered, unticked because the client didn't ask for it; the user grants it.
  const writeAccess = page.getByRole("checkbox", { name: /Change the design/ });
  await expect(writeAccess).not.toBeChecked();
  await writeAccess.check();
  await page.screenshot({ path: "test-results/mcp/consent.png" });
  // The client's redirect target isn't running: read the code from the redirect request.
  const [redirected] = await Promise.all([
    page.waitForRequest((r) => r.url().startsWith(REDIRECT)),
    page.getByRole("button", { name: "Allow" }).click(),
  ]);
  const back = new URL(redirected.url());
  expect(back.searchParams.get("state")).toBe("e2e");
  const code = back.searchParams.get("code") ?? "";

  const token = await request.post(`${MCP}/oauth/token`, {
    form: {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${MCP}/mcp`,
    },
  });
  expect(token.status()).toBe(200);
  const { access_token } = (await token.json()) as { access_token: string };
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await request.post(`${MCP}/mcp`, {
      headers: {
        authorization: `Bearer ${access_token}`,
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    });
    const text = await res.text();
    const json = text.startsWith("{")
      ? text
      : (text
          .split("\n")
          .find((l) => l.startsWith("data: "))
          ?.slice(6) ?? "{}");
    return (JSON.parse(json) as { result: { content: { text?: string }[]; isError?: boolean } })
      .result;
  };
  const listed = await call("list_projects", {});
  expect(listed.content[0]?.text).toContain(projectId);
  const project = await call("get_page_tree", { projectId, depth: 1, styles: false });
  const body = /<Frame id="([^"]+)"/.exec(project.content[0]?.text ?? "")?.[1] ?? "";
  const write = await call("insert_nodes", {
    projectId,
    parentId: body,
    index: 0,
    jsx: '<Stack tag="section" padding={48}><Text tag="h2">Written over MCP</Text></Stack>',
  });
  expect(write.isError ?? false, JSON.stringify(write)).toBe(false);

  // The editor, still open in another tab of the same user, shows the change live.
  const editor = await context.newPage();
  await editor.goto(`/p/${projectId}`);
  await expect(
    editor.locator('[data-zc-frame="desktop"]').getByText("Written over MCP"),
  ).toBeVisible();
  await editor.screenshot({ path: "test-results/mcp/editor-after-mcp-write.png" });

  // P7-11: the user leaves a page comment; the agent finds it, replies and resolves it. The
  // open editor shows the reply live, marked as the agent's, as the user's own comment.
  await editor.getByRole("tab", { name: "Comments" }).click();
  const pages = await call("list_pages", { projectId });
  const firstPage = /\[([\w-]+)\]/.exec(pages.content[0]?.text ?? "")?.[1] ?? "";
  const posted = await context.request.post(`/api/projects/${projectId}/comments`, {
    data: {
      pageId: firstPage,
      nodeId: null,
      breakpoint: "desktop",
      x: 0.5,
      y: 0.5,
      body: "Can the new section say hello?",
      mentions: [],
    },
    headers: { origin: new URL(editor.url()).origin },
  });
  expect(posted.status(), await posted.text()).toBe(201);
  const { thread } = (await posted.json()) as { thread: { id: string } };
  const comments = await call("get_comments", { projectId });
  expect(comments.content[0]?.text).toContain(`[${thread.id}]`);
  const reply = await call("reply_to_comment", {
    projectId,
    threadId: thread.id,
    body: "Done: it now says hello.",
  });
  expect(reply.isError ?? false, JSON.stringify(reply)).toBe(false);
  await editor.getByTestId("comment-thread").filter({ hasText: "say hello?" }).click();
  const agentReply = editor.getByTestId("comment").filter({ hasText: "Done: it now says hello." });
  await expect(agentReply).toBeVisible();
  await expect(agentReply.getByTestId("comment-agent")).toHaveText("via E2E MCP client");
  await editor.screenshot({ path: "test-results/mcp/editor-agent-reply.png" });
  if (process.env.ZEROCANVAS_SCREENSHOTS)
    await editor.screenshot({
      path: `${process.env.ZEROCANVAS_SCREENSHOTS}/comment-agent-reply.png`,
    });
  const resolved = await call("set_comment_resolved", {
    projectId,
    threadId: thread.id,
    resolved: true,
  });
  expect(resolved.isError ?? false, JSON.stringify(resolved)).toBe(false);

  // P10-4/P7-6: Settings → Connections lists external agents to connect, plus the connected client
  // with its project by name and when it was last used, and disconnects it after confirmation.
  await editor.goto("/settings/connections");
  const claudeCard = editor.getByTestId("external-agent-claude-code");
  await expect(claudeCard).toBeVisible();
  await claudeCard.getByRole("button", { name: "Connect with Claude Code" }).click();
  const connectDialog = editor.getByRole("dialog", { name: "Connect with Claude Code" });
  await expect(connectDialog).toBeVisible();
  await expect(connectDialog).toContainText(
    `claude mcp add --transport http zerocanvas ${MCP}/mcp`,
  );
  await connectDialog.getByRole("button", { name: "Done" }).click();
  await expect(connectDialog).toBeHidden();

  const row = editor.getByTestId("mcp-connection").filter({ hasText: "E2E MCP client" });
  await expect(row).toContainText("Read and change · Shared with MCP");
  await expect(row).toContainText("last used");
  const shots = process.env.ZEROCANVAS_SCREENSHOTS;
  if (shots) await editor.screenshot({ path: `${shots}/connections.png`, fullPage: true });
  // A click before hydration does nothing; the first DELETE may wait for a cold compile in dev.
  // Open the dialog again only while nothing is pending, so a slow request isn't retried.
  const disconnect = row.getByRole("button", { name: "Disconnect E2E MCP client" });
  const dialog = editor.getByRole("dialog", { name: "Disconnect E2E MCP client?" });
  await expect(async () => {
    if ((await row.count()) > 0 && !(await dialog.isVisible()) && (await disconnect.isEnabled()))
      await disconnect.click({ timeout: 5_000 });
    await expect(dialog).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 60_000 });
  if (shots) await editor.screenshot({ path: `${shots}/connections-confirm.png` });
  await dialog.getByRole("button", { name: "Disconnect" }).click();
  await expect(row).toHaveCount(0, { timeout: 30_000 });
  await editor.reload();
  await expect(editor.getByText("No MCP clients are connected.")).toBeVisible();
  const after = await request.post(`${MCP}/mcp`, {
    headers: {
      authorization: `Bearer ${access_token}`,
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    data: { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
  });
  expect(after.status()).toBe(401);
});
