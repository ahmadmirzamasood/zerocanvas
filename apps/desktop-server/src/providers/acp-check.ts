/**
 * Asks an installed ACP agent whether it is signed in and which models it offers, by starting it and
 * opening an empty session (`docs/engineering/DESKTOP_AGENTS.md §3.1`). ACP has no other check that
 * every agent supports.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelCatalogEntry } from "@zerocanvas/protocol";
import { catalogFromConfigOptions, parseConfigOptions } from "./acp-config-options.ts";
import {
  ACP_AUTH_REQUIRED,
  AcpConnection,
  type AcpLaunch,
  AcpRpcError,
  asRecord,
  asText,
  initializeAcpAgent,
} from "./acp-connection.ts";

export type AcpCheckResult =
  | { state: "ready"; models: ModelCatalogEntry[] }
  | { state: "signed-out" }
  | { state: "unavailable"; error: string };

export async function checkAcpAgent(
  launch: Omit<AcpLaunch, "cwd">,
  timeoutMs: number,
): Promise<AcpCheckResult> {
  // Agents read project settings from their folder, so it must be one nobody else can fill.
  const cwd = await mkdtemp(join(tmpdir(), "zerocanvas-agent-"));
  const connection = new AcpConnection({ ...launch, cwd });
  try {
    const agent = await initializeAcpAgent(connection, { ...launch, cwd }, timeoutMs);
    if (agent.authStatus) {
      const status = asRecord(await connection.request("auth/status", {}, timeoutMs));
      if (status?.state === "unauthenticated") return { state: "signed-out" };
    }
    const session = await connection.request("session/new", { cwd, mcpServers: [] }, timeoutMs);
    const sessionId = asText(asRecord(session)?.sessionId);
    if (agent.deleteSession && sessionId) {
      await connection.request("session/delete", { sessionId }, timeoutMs).catch(() => {});
    }
    return {
      state: "ready",
      models: catalogFromConfigOptions(launch.provider, parseConfigOptions(session)),
    };
  } catch (err) {
    if (err instanceof AcpRpcError && err.code === ACP_AUTH_REQUIRED) {
      return { state: "signed-out" };
    }
    return {
      state: "unavailable",
      error: err instanceof Error ? err.message : "The agent could not be started.",
    };
  } finally {
    await connection.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}
