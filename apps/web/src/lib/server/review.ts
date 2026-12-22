import "server-only";
/**
 * Feedback from visitors of a temporary link (PRD F18, F20, P9-3): no account, so everything here
 * is untrusted. The link's key is only in pages the visitor could open, which keeps people
 * without the password out; the hourly cap keeps the owner's inbox usable.
 */
import { type Db, forWorkspace } from "@zerocanvas/db";
import { renderReviewEmail } from "@zerocanvas/emails";
import {
  type ReviewInput,
  SITE_HOST,
  same,
  siteKey,
  siteRecord,
  takedownKey,
} from "@zerocanvas/protocol";
import { z } from "zod";
import { ApiFailure } from "./api";
import type { Notifier } from "./comments";

const PER_HOUR = 30;
const pagesSchema = z.array(z.object({ id: z.string(), path: z.string() })).min(1);

export type ReviewDeps = {
  db: Db;
  kv: { get(key: string): Promise<string | null> };
  files: { get(key: string): Promise<{ text(): Promise<string> } | null> };
  notifier: Notifier;
};

const normal = (path: string) => `/${path.replace(/^\/+|\/+$|\.html$/g, "")}`;

export async function reviewSite(
  deps: ReviewDeps,
  host: string,
  input: ReviewInput,
): Promise<void> {
  const closed = new ApiFailure(
    "NOT_FOUND",
    "This site isn't taking feedback anymore. Reply to the person who sent you the link.",
    404,
  );
  if (!SITE_HOST.test(host)) throw closed;
  const [stored, takedown] = await Promise.all([
    deps.kv.get(siteKey(host)),
    deps.kv.get(takedownKey(host)),
  ]);
  const site = stored && takedown === null ? siteRecord.safeParse(JSON.parse(stored)).data : null;
  if (!site?.reviewKey || !same(site.reviewKey, input.key) || site.expiresAt <= Date.now())
    throw closed;

  const repos = forWorkspace(deps.db, site.workspaceId);
  const link = await repos.tempLinks.byHost(host);
  const project = link && (await repos.projects.get(link.projectId));
  if (!project) throw closed;
  const hour = new Date().toISOString().slice(0, 13);
  if ((await repos.usage.incrementWithinLimit(hour, `review:${host}`, 1, PER_HOUR)) === null)
    throw new ApiFailure(
      "RATE_LIMITED",
      "This site got a lot of feedback in the last hour. Try again later.",
      429,
    );

  let url = `${deps.notifier.appUrl}/p/${project.id}`;
  if (input.comment === null) await repos.tempLinks.approve(host, input.name);
  else {
    const file = await deps.files.get(`ws/${site.workspaceId}/builds/${site.buildId}/pages.json`);
    const pages = pagesSchema.safeParse(file && JSON.parse(await file.text())).data;
    const page = pages?.find((p) => normal(p.path) === normal(input.path)) ?? pages?.[0];
    if (!page) throw closed;
    const thread = await repos.comments.create({
      projectId: project.id,
      pageId: page.id,
      nodeId: null,
      breakpoint: "desktop",
      x: 0,
      y: 0,
      author: { id: null, name: input.name, email: input.email },
      body: input.comment,
      mentions: [],
    });
    if (!thread) throw closed;
    url += `?comment=${thread.id}`;
  }
  await repos.audit.record({
    actorUserId: null,
    action: input.comment === null ? "temp_link.approve" : "temp_link.comment",
    targetType: "project",
    targetId: project.id,
  });

  // Whoever published the version asked for the feedback.
  const build = await repos.builds.get(site.buildId);
  const members = await repos.comments.members();
  const owner = members.find((m) => m.id === build?.createdBy) ?? members[0];
  if (!owner) return;
  try {
    await deps.notifier.send(
      await renderReviewEmail({
        to: owner.email,
        name: input.name,
        email: input.email,
        projectName: project.name,
        comment: input.comment,
        url,
      }),
    );
  } catch (e) {
    // The feedback is saved either way. Never log addresses or the comment.
    console.error("Review email failed", { error: e instanceof Error ? e.name : "unknown" });
  }
}
