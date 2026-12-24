import {
  type AgentProvider,
  type DesktopBridgeInfo,
  type DesktopMcpStatus,
  desktopConsentResponseSchema,
  desktopMcpConnectResponseSchema,
  desktopMcpStatusSchema,
  MCP_CLIENT_FOR_PROVIDER,
  type ProviderDetectionStatus,
} from "@zerocanvas/protocol";
import { z } from "zod";

export type DesktopAccessResult =
  | { outcome: "connected"; mcpStatus: DesktopMcpStatus }
  /** An older app version: the user approves on the consent page. */
  | { outcome: "page"; authUrl: string; mcpStatus: DesktopMcpStatus }
  | { outcome: "failed"; message: string };

/** The server and the local runtime use different error codes; only the message is needed. */
const errorSchema = z.object({ error: z.object({ message: z.string().min(1) }) });

const FAILED = "Could not connect your agents to this project. Try again.";

/** Whether opening a project should connect it: never after the user disconnected it. */
export function shouldConnectOnOpen(input: {
  mcpStatus: DesktopMcpStatus | null;
  provider: AgentProvider;
  providers: readonly Pick<ProviderDetectionStatus, "provider" | "installed" | "authenticated">[];
}): boolean {
  const { mcpStatus, provider, providers } = input;
  if (!mcpStatus || mcpStatus.connected || mcpStatus.disconnected) return false;
  return (
    MCP_CLIENT_FOR_PROVIDER[provider] !== undefined &&
    providers.some((p) => p.provider === provider && p.installed && p.authenticated)
  );
}

/**
 * Connects the local agents to the open project (P11-23). The local runtime starts the
 * authorization, this page approves it with the user's session, and the runtime gets the token.
 * The runtime's key goes only to the runtime, and the token never reaches this page.
 */
export async function connectDesktopProject(input: {
  bridge: Pick<DesktopBridgeInfo, "httpUrl" | "token">;
  mcpUrl: string;
  projectId: string;
  provider: AgentProvider;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}): Promise<DesktopAccessResult> {
  const { bridge, mcpUrl, projectId, provider } = input;
  const fetchImpl = input.fetchImpl ?? ((url, init) => fetch(url, init));
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const runtime = (path: string, body: unknown) =>
    post(`${bridge.httpUrl}${path}`, body, { authorization: `Bearer ${bridge.token}` });
  const failed = async (res: Response): Promise<DesktopAccessResult> => {
    const parsed = errorSchema.safeParse(await res.json().catch(() => null));
    return { outcome: "failed", message: parsed.success ? parsed.data.error.message : FAILED };
  };

  let started: Response;
  try {
    const request = { projectId, mcpUrl, provider };
    started = await runtime("/mcp/oauth/start", { ...request, inApp: true });
    // App versions before P11-23 refuse the unknown field.
    if (started.status === 400) started = await runtime("/mcp/oauth/start", request);
  } catch {
    return { outcome: "failed", message: "Could not reach the local ZeroCanvas Desktop runtime." };
  }
  if (!started.ok) return failed(started);
  const parsed = desktopMcpConnectResponseSchema.safeParse(await started.json());
  if (!parsed.success) return { outcome: "failed", message: FAILED };
  const start = parsed.data;
  if (start.status === "connected") return { outcome: "connected", mcpStatus: start.mcpStatus };
  if (start.status === "needs_consent") {
    return { outcome: "page", authUrl: start.authUrl, mcpStatus: start.mcpStatus };
  }

  try {
    const consent = await post("/api/mcp/desktop-consent", {
      request: start.consentRequest,
      projectId,
    });
    if (!consent.ok) return failed(consent);
    const signed = desktopConsentResponseSchema.parse(await consent.json());
    const approved = await runtime("/mcp/oauth/approve", { state: start.state, ...signed });
    if (!approved.ok) return failed(approved);
    const mcpStatus = desktopMcpStatusSchema.parse(await approved.json());
    return { outcome: "connected", mcpStatus };
  } catch {
    return { outcome: "failed", message: FAILED };
  }
}
