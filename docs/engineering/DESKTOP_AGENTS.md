# ZeroCanvas Desktop & Local Agent Orchestration

> Engineering specification for Phase P11 (`docs/project/PLAN.md`). Defines how ZeroCanvas Desktop auto-detects locally installed AI coding agents, surfaces capability-driven model and reasoning-effort controls in the editor, injects project-scoped ZeroCanvas MCP access, and tracks live provider quotas with automatic rate-limit recovery.

## 1. Overview & Goals

ZeroCanvas's hosted web app (`apps/web`) has no built-in LLM runner or platform model keys (`docs/project/MEMORY.md`, 2026-12-07): web users connect external MCP clients to `workers/mcp`. **ZeroCanvas Desktop** brings in-editor agent orchestration to desktop users without requiring BYOK API keys or platform token billing:

- **Zero-config local agent detection**: On launch, the desktop runtime discovers AI agent CLIs already installed and signed in on the user's machine (`claude`, `codex`, `cursor`, `opencode`, `grok`, `droid`, `devin`, `antigravity`, `pi`, `omp`).
- **One design source of truth**: Every design mutation from a local agent still flows through ZeroCanvas MCP (`workers/mcp` → `AgentTools` → `ProjectRoom` Loro CRDT ops), preserving schema validation, plan limits, undo transactions, and audit logging.
- **Capability-driven model & effort UX**: Models and reasoning-effort ladders are declared via shared schemas (`packages/protocol`) and merged with live runtime discovery, rendered as an interactive model picker and effort-bar slider in `packages/editor`.
- **Live quota visibility & rate-limit recovery**: The desktop runtime polls provider CLI quotas locally with strict multi-account isolation and automatically pauses/resumes turns across rate-limit windows.

When ZeroCanvas runs in a standard browser without the desktop bridge, the web editor behaves exactly as in P10 (the in-editor agent composer stays hidden and the Agents panel shows remote MCP setup instructions).

---

## 2. System Topology

```
┌─────────────────────────────────────────────────────────────────────────┐
│ ZeroCanvas Desktop (User Machine)                                       │
│                                                                         │
│  ┌──────────────────────────────┐     IPC / Loopback HTTP+WS (Bearer)   │
│  │ Electron Shell (apps/desktop)├────────────────────────────────────┐  │
│  │  • Loads ZeroCanvas web UI   │                                    │  │
│  │  • Preload capability flag   │                                    ▼  │
│  └──────────────────────────────┘   ┌────────────────────────────────┐  │
│                                     │ Local Runtime Daemon           │  │
│                                     │ (apps/desktop-server)          │  │
│                                     │  • CLI & auth auto-detection   │  │
│                                     │  • ProviderAdapter registry    │  │
│                                     │  • Runtime discovery cache     │  │
│                                     │  • ZeroCanvas MCP injection    │  │
│                                     │  • Local stdio/HTTP connectors │  │
│                                     │  • Usage fetchers & recovery   │  │
│                                     └───────┬────────────────┬───────┘  │
│                                             │ spawns / stdio │          │
│                                             ▼                │          │
│                                  ┌────────────────────┐      │          │
│                                  │ Local Agent CLIs   │      │          │
│                                  │ (claude, codex, …) │      │          │
│                                  └─────────┬──────────┘      │          │
└────────────────────────────────────────────┼─────────────────┼──────────┘
                                             │ MCP (Streamable HTTP + OAuth 2.1)
                                             ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ ZeroCanvas Cloud (Cloudflare)                                           │
│  workers/mcp  ──RPC──▶  workers/agent (AgentTools)  ──▶  ProjectRoom DO │
│  (OAuth, metering)      (applyTransaction + caps)        (Loro CRDT)    │
└─────────────────────────────────────────────────────────────────────────┘
```

### Boundaries
- **Desktop Shell (`apps/desktop`)**: Thin Electron host that starts the local runtime daemon on an ephemeral loopback port (`127.0.0.1:<port>`) with a per-launch random bearer secret, and exposes a minimal preload bridge so `apps/web` / `packages/editor` can discover the loopback endpoint and token. It adds that endpoint to `connect-src` for app-origin pages only; the hosted CSP doesn't allow loopback.
- **Local Runtime Daemon (`apps/desktop-server`)**: Node process owning provider subprocesses, CLI probes, SQLite/local state (sessions, thread transcripts, discovery cache, recovery state), live usage polling, and MCP transport bridging.
- **ZeroCanvas Cloud (`apps/web`, `workers/mcp`, `workers/agent`, `workers/realtime`)**: Remains authoritative for projects, documents, assets, OAuth grants, plan limits, and weekly MCP metering (`METRICS.mcpCalls`).

### Packaging (Windows)
- `pnpm --filter @zerocanvas/desktop dist:win` writes `apps/desktop/release/ZeroCanvas-Setup-<version>.exe`. It installs for the current user, without administrator rights. The version comes from `apps/desktop/package.json`.
- An installed app opens `INSTALLED_DESKTOP_APP_URL` (`apps/desktop/src/config.ts`), which is staging until production is live. `ZEROCANVAS_DESKTOP_APP_URL` overrides it.
- The runtime is in `resources/desktop-server`, outside the app archive, and runs on Electron's Node. No separate Node install is needed.
- The installer isn't signed, so Windows warns about an unknown publisher. There are no automatic updates yet.

### Signing in
Google and GitHub sign-in never runs inside the app window (RFC 8252):
1. The app page calls `signInWithBrowser` on the preload bridge. The shell creates a verifier, a state and a `127.0.0.1` listener, then opens `/desktop-sign-in` in the browser with the verifier's SHA-256 challenge.
2. The user signs in there and confirms the account. `POST /api/auth/desktop/authorize` returns a one-time code that lasts 2 minutes; only its hash is stored. The page passes it to the listener with the state.
3. The app page sends the code and verifier to `POST /api/auth/desktop/exchange` and gets its own session. Signing out of the browser doesn't sign out the app.

An emailed sign-in link works the same way: the app page calls `startEmailSignIn`, and the link leads to the path it returns (`provider=email`). The listener is on the app's computer, so the link must be opened there.

Older app versions lack these bridge methods and keep signing in inside the window, or in the browser for emailed links.

---

## 3. Local Provider Detection & Adapter Registry

### 3.1 Startup Auto-Detection & Health Probes
When the local daemon starts (and on user-triggered refresh in Settings → Agents):
1. **Binary discovery**: Resolve each registered provider's binary on `PATH` or from a user-overridden `binaryPath` setting.
2. **Non-interactive auth & health probe**: Execute a bounded, non-interactive status check (e.g., `claude auth status`, `codex` auth/version probe) and check standard local CLI config homes (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, etc.).
3. **Provider status snapshot**: Emit `{ provider, installed, authenticated, version, binaryPath, accountLabel?, error? }` to the desktop UI so unavailable CLIs show clear install/sign-in instructions without blocking available ones.
4. **No secret exfiltration**: Local CLI tokens, keychains, and auth files stay strictly inside the local daemon and CLI subprocesses. Nothing is sent to ZeroCanvas Cloud or written to logs.

### 3.2 `ProviderAdapter` Contract
All providers sit behind a single `ProviderAdapter` interface inside `apps/desktop-server`:
- **Core lifecycle**: `startSession`, `listSessions`, `inspectSession`, `sendTurn`, `steerTurn` (optional), `interruptTurn`, `stopSession`, `stopAll`.
- **Approvals & structured input**: Handle tool/command approval requests and structured user questions over the canonical event stream.
- **Canonical event stream**: Adapters translate native CLI/protocol output into typed `ProviderRuntimeEvent` values over a **bounded callback ingress queue** with explicit overflow handling so slow consumers never cause unbounded memory growth.
- **Capability flags**: Adapters advertise explicit capabilities (`supportsModelSwitch`, `supportsTurnSteer`, `supportsRuntimeModelDiscovery`, `supportsSkills`, `supportsSlashCommands`, `supportsUsagePolling`) instead of UI code switching on provider names.

### 3.3 Provider Families
- **Native adapters**: Dedicated adapters for providers whose native runtime exposes unique session, thinking, or reset-credit semantics (`claudeAgent`, `codex`, `pi`, `omp`).
- **Shared ACP runtime**: Providers speaking the Agent Client Protocol (`cursor`, `devin`, `antigravity`, `grok`, `droid`, `opencode`) share a common `AcpSessionRuntime` layer for spawning, framing, cancellation, and event normalization.
  - **Supported agents**: an agent can be used only if `MCP_CLIENT_FOR_PROVIDER` (`packages/protocol/src/mcp.ts`) gives it a name on the MCP server's allowlist: Claude Code, Codex, Grok Build and Antigravity. Others are detected but never started, and must not connect under another agent's name. Cursor points to Grok Build. Devin, Droid and OpenCode have a working adapter but no server access; Pi and Oh My Pi have neither.
  - **Protocol**: ACP v1. `acp-connection.ts` is the JSON-RPC connection and handshake, `acp-check.ts` the sign-in check, `acp-config-options.ts` the model and effort lists, `acp-runtime.ts` a conversation. Launch commands follow the ACP registry.
  - **Sign-in check**: the agent is started and asked for an empty session in a temporary folder. "Authentication required" means signed out; any other failure means it can't start. The session is deleted if the agent supports that; otherwise it stays in the agent's history.
  - **Models**: only what the agent lists in `configOptions` is offered or sent. "Default" keeps the agent's own setting. Effort levels are known only for the agent's current model.
  - **MCP credentials**: ACP agents keep the MCP servers they start with, so they get a random key for `/mcp/proxy/<projectId>` instead of the project token, which expires. The key opens only that route. Agents without HTTP MCP support use the stdio proxy; third-party HTTP connectors are left out for them.
  - **Permissions** (P11-23): Antigravity's calls to the open project's own tools run without asking. ACP has no field for the MCP server, so `isProjectToolCall` (`acp-runtime.ts`) matches only the exact request we recorded from Antigravity 1.6.3: tool `call_mcp_tool` with `rawInput.ServerName` equal to `zerocanvas`, in a session we gave that server to. It answers "allow once", never "always", and never looks at titles or other free text. Everything else asks in the panel with Allow, Always allow (if offered) and Deny: shell commands, files, other MCP servers, requests in any other shape, and every other ACP agent (Grok Build included) until its real requests have been recorded. Known limit: a server the user added to Antigravity under the same name, `zerocanvas`, can't be told apart.
  - **Recovery**: an agent that ignores Stop for 10 s is closed. After that, or after a crash, the next message starts it again without its earlier conversation.

---

## 4. Capability-Driven Model Selection & Reasoning Efforts

### 4.1 Shared Contracts (`packages/protocol`)
Define typed Zod schemas in `packages/protocol` (no `any`) shared by `apps/desktop-server`, `apps/web`, and `packages/editor`:

- **`EffortControlSource`**: `"api-effort" | "provider-setting" | "prompt-prefix"`
  - `"api-effort"`: Sent natively via the provider's CLI/API reasoning parameter.
  - `"provider-setting"`: Mapped to a provider-specific setting (`apiEffortValue`).
  - `"prompt-prefix"`: Prepended/injected as a mode directive when the provider exposes prompt-triggered modes (e.g., `ultrathink` / `ultracode`).
- **`EffortOption`**: `{ value: string, label: string, description?: string, isDefault?: true, controlSource?: EffortControlSource, apiEffortValue?: string }`
- **`ProviderOptionDescriptor`**: Dynamic `select` or `boolean` option descriptors returned by runtime discovery so new provider flags render without waiting for a UI release.
- **`ModelCapabilities`**:
  - `reasoningEffortLevels: EffortOption[]`
  - `supportsFastMode: boolean`
  - `supportsThinkingToggle: boolean`
  - `promptInjectedEffortLevels: string[]`
  - `contextWindowOptions: { value: string, label: string, isDefault?: true }[]`
  - `autoCompactWindowOptions?: { value: string, label: string, isDefault?: true }[]`
  - `contextWindowTokens?: number`
  - `optionDescriptors?: ProviderOptionDescriptor[]`
- **`ProviderModelOptions`**: Per-provider typed option structs (e.g., `codex: { reasoningEffort?, fastMode?, serviceTier? }`, `claudeAgent: { thinking?, effort?, fastMode?, autoCompactWindow? }`, `pi`/`omp: { thinkingLevel? }`, `grok`/`droid`/`devin`/`cursor`/`antigravity: { reasoningEffort?, modelVariant? }`, `opencode: { variant?, agent? }`).

### 4.2 Static Catalog + Runtime Discovery Cache
- `packages/protocol` ships a curated static fallback catalog per provider so drafts, offline views, and unit tests always have deterministic capabilities.
- `apps/desktop-server` runs runtime model/effort discovery against installed CLIs (e.g., `model/list` or ACP capability negotiation), caches the merged catalog locally per provider instance, and pushes updates to the editor.
- Persisted thread selections normalize legacy/removed effort or context-window fields cleanly through a single compatibility helper.

### 4.3 Editor Composer UI (`packages/editor`)
- **`ComposerModelPicker`**: Grouped by detected provider, with provider status badges, starred/pinned favorites, fast-mode/thinking toggles, and context-window selector.
- **`ComposerEffortBars` & Effort Slider**:
  - Visualizes the active model's `reasoningEffortLevels` ladder as clickable/hover-previewed bars beside the model trigger, plus a slider popover with level descriptions.
  - Pure step logic (`accumulateEffortWheel`, `resolveEffortSliderKeyIndex`) handles mouse-wheel and trackpad gestures (40 px CSS travel per step, 250 ms gesture gap, immediate reversal reset) and keyboard slider navigation (`ArrowUp`/`ArrowRight`, `ArrowDown`/`ArrowLeft`, `Home`, `End`).
  - Automatically hidden for models with an empty effort ladder.

---

## 5. MCP Bridging (Project Injection & Local Connectors)

### 5.1 Automatic ZeroCanvas Project MCP Injection
When the user starts or resumes an agent thread inside ZeroCanvas Desktop for project `P`:
1. The desktop app ensures an OAuth 2.1 connection exists against `workers/mcp` (scoped to the active workspace and project `P`, with `read` and `write` scopes) by itself when a project opens and the selected agent is ready (P11-23). There is no page to approve: the user is signed in to the app and opened the project. If that fails, the first message tries again and shows why.
   - **How:** the page asks the runtime to start (`POST /mcp/oauth/start` with `inApp`). The runtime calls the MCP worker's `/authorize` itself and gets the signed consent request. The page has it approved for the open project with the user's session (`POST /api/mcp/desktop-consent`) and returns the signed grant (`POST /mcp/oauth/approve`). The runtime finishes the PKCE exchange. The page never sees a token, and the web app never sees the runtime's key.
   - **One client per computer:** the runtime reuses its OAuth client for every project, because the Free plan allows one connected client. The grant is still per project, and a new one replaces only the same project's. Settings → Connections shows the name of the agent that connected first; all local agents share the access.
   - **Disconnecting lasts:** after a disconnect here or in Settings, the project stays disconnected until the user selects Connect. Access that went unused for 30 days looks the same to the runtime. Revoking in Settings stops the agent's calls at once, but the panel can say "connected" for up to an hour, until the next token renewal.
   - **When access can't be renewed** (P11-25): access lasts an hour and the runtime renews it before a turn, trying three times while ZeroCanvas doesn't answer. If that fails, the page connects the project again once and sends the message. If that fails too, the panel says ZeroCanvas can't be reached and puts the message back in the box. Access the user ended is never restored this way.
   - **Older app versions** don't know `inApp`; for them the first message opens `/mcp/consent`, which returns to `127.0.0.1`, the runtime's own address on this computer.
2. When `apps/desktop-server` spawns the local agent session, it injects a project-scoped MCP server entry (reserved name `zerocanvas`) pointing either directly to `ZEROCANVAS_MCP_URL/mcp` with the short-lived bearer token or through a local authenticated stdio proxy in `apps/desktop-server` (for CLIs that only support stdio MCP).
3. All tool calls (`list_skills`, `get_skill`, design reads/writes, `screenshot`) execute in `workers/agent` (`AgentTools`) and commit atomic transactions to `ProjectRoom` so the live canvas, Code View, and undo history update in real time.
4. For Claude Code and Codex the injected `zerocanvas` tools are pre-approved, because those CLIs run non-interactively (for ACP agents, see §3.3). They are limited to one project and can't publish, bill or delete projects. Every other tool keeps the user's own CLI permissions. The project token is renewed before each turn.
5. Agents run in a private folder per project (`~/.zerocanvas/desktop/workspaces/<projectId>`), and the runtime's own bearer token is removed from their environment. Each session is told which project is open and to edit it through the MCP tools, not files (`projectInstructions`).

### 5.2 Outbound Local & Remote MCP Connectors (Desktop-Only)
Desktop users may optionally attach third-party MCP servers (e.g., Figma, Linear, Notion, local design-system servers) to their local agent sessions:
- **Remote HTTP/OAuth connectors**: Loopback OAuth flow handled by `apps/desktop-server`; tokens stored in the local OS-protected secret store, never uploaded to ZeroCanvas Cloud.
- **Local stdio connectors**: Spawned through a shared subprocess boundary with **ambient credential stripping** (ZeroCanvas OAuth tokens and unrelated provider keys are removed from `env`), bounded startup timeouts, and owned process-tree cleanup on disconnect or app exit.
- Newly added connectors apply to **new threads**; running threads keep a stable connector set.

---

## 6. Live Provider Usage & Rate-Limit Auto-Recovery

### 6.1 `ProviderUsageFetcher` Registry & Multi-Account Isolation
- Each supported provider implements a non-throwing `ProviderUsageFetcher` returning a `ServerProviderUsageSnapshot` (`status: "ok" | "needs-auth" | "error"`, quota windows, `resetAt`, optional extra credits).
- **Account isolation**: Requests carry an optional `ProviderInstanceId` and `isolateCredentials` flag so multiple accounts never mix cached quotas or ambient environment credentials.
- **Cache invalidation**: Each fetcher optionally exposes `cacheKey(ctx)` (non-secret fingerprint of active credentials) so switching accounts invalidates cached snapshots immediately before TTL expiry.
- **Token analytics**: `apps/desktop-server` reads Claude Code and Codex transcripts locally and shows tokens and an estimated cost per model, only for sessions that ran in ZeroCanvas project folders in the last 30 days (P11-23). Each response counts once, although Claude Code writes a line per content block and copies lines into resumed sessions. Prices are public API list prices per model version, including one-hour cache writes (2x input) and fast mode; update `MODEL_PRICING_TABLE` when a provider changes them. The scan reads files in small pieces, so agents and requests are served meanwhile, and reads a file again only when its size or time changed. The page says it is an estimate and not a bill. Antigravity and Grok Build report no tokens. The summary appears in desktop **Settings → Usage** alongside ZeroCanvas's existing **Weekly MCP Calls** meter (`GET /api/usage`).

### 6.2 Rate-Limit Auto-Recovery
- When an active turn fails with a provider rate-limit refusal carrying a `resetAt` timestamp, the local orchestration layer transitions the thread to a paused recovery state (`UsageLimitRecovery`):
  - Bound to an opaque, non-secret `bindingKey` (account + launch configuration fingerprint), `recoveryIdentity`, and `policyEpoch` so a changed account or edited config never silently resumes on the wrong credentials.
  - The editor thread renders a **`UsageLimitPauseDivider`** with a live countdown to `resetAt` and a **Cancel** action.
  - Clicking **Stop** records `usageLimitRecoveryCancelledTurnId` so a late terminal event can never re-arm recovery.
  - Once `resetAt` passes without cancellation, the local daemon automatically dispatches a continuation turn (`state: "waiting" → "resuming"`).

---

## 7. Security & Plan-Limit Invariants

All rules from `docs/engineering/SECURITY.md` and `docs/engineering/limit-audit.md` continue to hold:
1. **Loopback isolation**: `apps/desktop-server` binds strictly to `127.0.0.1`, validates a per-launch random bearer token on every HTTP/WebSocket request, and validates `Origin` against the desktop shell origin.
2. **Server-side plan enforcement**: Every design change made by a local agent goes through `workers/mcp` → `AgentTools` → `ProjectRoom`, so Free/Pro limits (`projects`, `pagesPerProject`, `mcpCallsPerWeek`, `mcpCallsPerMinute`, `customSkills`, downgrade read-only projects) remain enforced server-side in D1 and DOs.
3. **Untrusted data separation**: Provider outputs, external MCP tool responses, and repository/skill contents are treated as untrusted data and never granted direct access to ZeroCanvas Cloud internals outside the scoped MCP tools.
4. **License & clean-room compliance**: All new dependencies added for `apps/desktop` and `apps/desktop-server` must satisfy the allowlist in `AGENTS.md` and pass `pnpm check:licenses`.
