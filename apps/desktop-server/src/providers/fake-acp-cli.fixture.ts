/**
 * A stand-in agent CLI that speaks Agent Client Protocol v1 and refuses requests the protocol does
 * not define, so a client that drifts from the spec fails here instead of on a user's machine.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type FakeAcpOptions = {
  /** `refuses`: `session/new` answers "authentication required". */
  auth?: "signed-in" | "refuses" | "status-signed-out";
  httpMcp?: boolean;
  systemPrompt?: boolean;
  configOptions?: boolean;
  authMethods?: string[];
  /** What `--version` prints. */
  version?: string;
  /** Exits on `acp` like a CLI without ACP support. */
  noAcp?: boolean;
};

export type LoggedMessage = {
  argv?: string[];
  env?: Record<string, string>;
  method?: string;
  id?: unknown;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
};

const SCRIPT = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const opts = JSON.parse(process.env.FAKE_ACP_OPTIONS ?? "{}");
const log = (entry) => appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(entry) + "\\n");
const argv = process.argv.slice(2);

if (argv[0] === "--version") {
  process.stdout.write((opts.version ?? "fake-agent 1.2.3") + "\\n");
  process.exit(0);
}
if (opts.noAcp) {
  process.stderr.write("unknown command\\n");
  process.exit(2);
}
log({ argv, env: { DROID_DISABLE_AUTO_UPDATE: process.env.DROID_DISABLE_AUTO_UPDATE ?? "" } });
// More than a pipe buffer: an undrained stderr would block the agent here.
process.stderr.write("x".repeat(300000) + "\\n");

const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");
const ok = (id, result) => send({ id, result });
const fail = (id, code, message, data) => send({ id, error: { code, message, ...(data ? { data } : {}) } });
const update = (u) => send({ method: "session/update", params: { sessionId: "remote-1", update: u } });
const text = (t, messageId) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: t }, ...(messageId ? { messageId } : {}) });

const config = { model: "auto", effort: "medium" };
const configOptions = () => opts.configOptions === false ? undefined : [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: config.model, options: [
    { group: "main", name: "Main", options: [{ value: "auto", name: "Auto" }, { value: "big-1", name: "Big 1" }] },
  ] },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: config.effort, options: [
    { value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" },
  ] },
];

const only = (params, allowed) => Object.keys(params ?? {}).find((k) => !allowed.includes(k));
const badServer = (s) => {
  if (s.type === "http") return !opts.httpMcp && "http not supported" || !Array.isArray(s.headers) && "http headers must be a list";
  if ("type" in s) return "stdio servers have no type";
  return (!Array.isArray(s.args) || !Array.isArray(s.env)) && "stdio args and env must be lists";
};

let prompt = null;
let authenticated = !(opts.authMethods?.length);

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log(msg);
  const p = msg.params;
  const extra = {
    "session/new": ["cwd", "mcpServers", ...(opts.systemPrompt ? ["systemPrompt"] : [])],
    "session/prompt": ["sessionId", "prompt"],
    "session/cancel": ["sessionId"],
    "session/set_config_option": ["sessionId", "configId", "value"],
  }[msg.method];
  const unknown = extra && only(p, extra);
  if (unknown) return fail(msg.id, -32602, "Unknown field " + unknown);

  switch (msg.method) {
    case "initialize":
      return ok(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          mcpCapabilities: { http: opts.httpMcp === true },
          sessionCapabilities: { ...(opts.systemPrompt ? { systemPrompt: {} } : {}), delete: {} },
          ...(opts.auth === "status-signed-out" ? { auth: { status: {} } } : {}),
        },
        authMethods: (opts.authMethods ?? []).map((id) => ({ id, name: id })),
      });
    case "auth/status":
      return ok(msg.id, { state: "unauthenticated" });
    case "authenticate":
      authenticated = opts.authMethods.includes(p.methodId);
      return authenticated ? ok(msg.id, {}) : fail(msg.id, -32602, "Unknown method");
    case "session/new": {
      if (opts.auth === "refuses" || !authenticated) return fail(msg.id, -32000, "Authentication required");
      const bad = p.mcpServers.map(badServer).find(Boolean);
      if (bad) return fail(msg.id, -32602, bad);
      return ok(msg.id, { sessionId: "remote-1", configOptions: configOptions() });
    }
    case "session/delete":
      return ok(msg.id, {});
    case "session/set_config_option":
      config[p.configId] = p.value;
      return ok(msg.id, { configOptions: configOptions() });
    case "session/cancel":
      return;
    case "session/prompt": {
      const said = p.prompt.map((c) => c.text).join("\\n");
      prompt = msg.id;
      if (said.includes("CRASH")) process.exit(3);
      if (said.includes("SIGNED_OUT")) return fail(msg.id, -32000, "Authentication required");
      if (said.includes("RATE_LIMIT"))
        return fail(msg.id, -32029, "Rate limit exceeded", { code: "RATE_LIMIT", resetAt: "2026-12-13T01:00:00.000Z" });
      if (said.includes("REFUSE")) return ok(msg.id, { stopReason: "refusal" });
      if (said.includes("IGNORE_CANCEL")) return text("Working");
      if (said.includes("APPROVAL"))
        return send({ id: "perm-1", method: "session/request_permission", params: {
          sessionId: "remote-1",
          toolCall: { toolCallId: "t9", title: "Run build", kind: "execute", rawInput: { command: "npm run build" } },
          options: [
            { optionId: "yes-1", name: "Allow", kind: "allow_once" },
            { optionId: "yes-all", name: "Always", kind: "allow_always" },
            { optionId: "no-1", name: "Reject", kind: "reject_once" },
          ],
        } });
      if (said.includes("PERMISSION "))
        return send({ id: "perm-1", method: "session/request_permission", params: {
          sessionId: "remote-1",
          ...JSON.parse(said.slice(said.indexOf("PERMISSION ") + 11)),
        } });
      const wait = said.includes("SLOW") ? 700 : 0;
      setTimeout(() => {
        update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
        text("Reading ", "m1");
        text("the page.", "m1");
        update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "get_design_context", status: "pending" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
        text("Done é.", "m2");
        send({ id: 77, method: "fs/read_text_file", params: { path: "/etc/passwd" } });
        ok(msg.id, { stopReason: "end_turn" });
      }, wait);
      return;
    }
  }
  if (msg.id === "perm-1") {
    const { outcome, optionId } = msg.result.outcome;
    text("Permission " + (optionId ?? outcome));
    return ok(prompt, { stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" });
  }
});
`;

export function createFakeAcpCli(options: FakeAcpOptions = {}, name = "fake-acp") {
  const dir = mkdtempSync(join(tmpdir(), "zc-fake-acp-"));
  const scriptPath = join(dir, `${name}.mjs`);
  const logPath = join(dir, "log.ndjson");
  writeFileSync(scriptPath, SCRIPT, "utf8");
  const windows = process.platform === "win32";
  const binaryPath = join(dir, windows ? `${name}.cmd` : name);
  writeFileSync(
    binaryPath,
    windows
      ? `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`,
    "utf8",
  );
  if (!windows) chmodSync(binaryPath, 0o755);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    XAI_API_KEY: undefined,
    FAKE_ACP_OPTIONS: JSON.stringify(options),
    FAKE_ACP_LOG: logPath,
  };
  return {
    dir,
    binaryPath,
    env,
    messages: (): LoggedMessage[] =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as LoggedMessage)
        : [],
  };
}
