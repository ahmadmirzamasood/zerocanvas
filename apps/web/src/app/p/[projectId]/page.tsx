import { codeAccess, limitFor, planForWorkspace } from "@zerocanvas/billing";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { ProjectEditor } from "@/components/editor/project-editor";
import { getServerContext } from "@/lib/server/context";
import { mcpEnv } from "@/lib/server/mcp";
import { previewOrigin } from "@/lib/server/preview";
import { isProjectId, PLAN_READ_ONLY_MESSAGE } from "@/lib/server/projects";
import { requireWorkspace } from "@/lib/server/session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Editor · ZeroCanvas" };

export default async function EditorPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Partial<Record<"comment" | "publish" | "preview", string | string[]>>>;
}) {
  const { projectId } = await params;
  if (!isProjectId(projectId)) notFound();
  const { repos, workspace, user } = await requireWorkspace();
  // `?comment=<thread>` from a notification email; only an id-shaped value is passed on.
  // `?preview=<page>` from an agent's `get_preview_link` opens Preview on that page (P7-14).
  const { comment, publish, preview } = await searchParams;
  const idShaped = (v: unknown) =>
    typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
  const initialThreadId = idShaped(comment);
  const project = await repos.projects.get(projectId);
  if (!project) notFound();
  const plan = planForWorkspace(workspace);
  const editable = await repos.projects.isEditable(project.id, limitFor(plan, "projects"));
  const serverCtx = await getServerContext();
  const mcp = mcpEnv(serverCtx.env as unknown as Record<string, unknown>);
  return (
    <ProjectEditor
      projectId={project.id}
      projectName={project.name}
      previewOrigin={previewOrigin(serverCtx)}
      mcpUrl={mcp?.ZEROCANVAS_MCP_URL ?? null}
      codeAccess={codeAccess(plan)}
      readOnly={editable ? null : PLAN_READ_ONLY_MESSAGE}
      me={{ id: user.id, name: user.name }}
      initialThreadId={initialThreadId}
      openPublish={publish === "github" || publish === "vercel" ? publish : undefined}
      openPreview={idShaped(preview) ?? undefined}
    />
  );
}
