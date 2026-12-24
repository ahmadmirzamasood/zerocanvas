/**
 * What the editor needs from the app that hosts it. The app owns the document store
 * (`@zerocanvas/sync` in apps/web); the editor only reads the document and sends ops.
 */
import type { Asset, IconSvg, ProjectDocument } from "@zerocanvas/model";
import type { Op } from "@zerocanvas/ops";
import type {
  AgentApprovalDecision,
  AgentModelSelection,
  AgentProvider,
  CommentAnchor,
  CommentMember,
  CommentThreadView,
  CommentView,
  DesktopMcpStatus,
  GitHubPublishInput,
  GitHubPublishStatus,
  HistoryLimits,
  ModelCatalogEntry,
  ProviderDetectionStatus,
  ProviderUsageSnapshot,
  RevisionView,
  TempLinkInput,
  TempLinkStatus,
  UsageLimitRecovery,
  VercelPublishInput,
  VercelPublishStatus,
} from "@zerocanvas/protocol";
import type { AgentActivity } from "./agent/agent-activity.ts";

export type SyncSummary = {
  status: "loading" | "connecting" | "online" | "offline";
  /** Local transactions the room hasn't confirmed yet. */
  pending: number;
  canUndo: boolean;
  canRedo: boolean;
  /** The last change the room or local validation refused. */
  lastError: { message: string } | null;
};

/** The workspace storage used against the plan (Assets panel meter); null = unlimited. */
export type AssetUsage = {
  bytes: number;
  files: number;
  maxBytes: number | null;
  maxFiles: number | null;
  maxFileBytes: number | null;
};

/** Uploads and file URLs (P5-4). The app checks, sanitizes and stores files server-side. */
/** Assets the server added to this project for a paste from another one (P4B-12). */
export type CopiedAssets = {
  ok: true;
  /** Source asset id → this project's asset for the same stored file. */
  assets: Record<string, Asset>;
  /** Assets that stayed behind, with the reason to show. */
  refused: { id: string; message: string }[];
};

export type AssetHost = {
  /** Uploads one file; the asset comes back ready for an `upsertAsset` op. */
  upload: (file: File) => Promise<{ ok: true; asset: Asset } | { ok: false; message: string }>;
  /** An authorized URL for the file, optionally a resized variant. */
  url: (asset: Asset, width?: number) => string;
  usage: () => Promise<AssetUsage | null>;
  /**
   * Brings assets of another project in the same workspace into this one (P4B-12), so a
   * paste keeps their images. Absent where that isn't available.
   */
  copy?: (
    sourceProjectId: string,
    assetIds: string[],
  ) => Promise<CopiedAssets | { ok: false; message: string }>;
};

/** One page exported as an image (Page inspector, Export section). */
export type ImageExportRequest = {
  pageId: string;
  breakpoint: "desktop" | "tablet" | "mobile";
  format: "png" | "jpeg" | "webp";
  scale: number;
  /** JPEG and WebP only. */
  quality?: number;
  /** One layer instead of the whole page. */
  nodeId?: string;
};

/** Image export (P5-9); the plan's largest scale is enforced server-side. */
export type ExportHost = {
  /** The largest scale the plan allows, or null when it can't be read. */
  maxScale: () => Promise<number | null>;
  image: (
    input: ImageExportRequest,
  ) => Promise<{ ok: true; image: Blob } | { ok: false; message: string }>;
};

export type Result<T> = ({ ok: true } & T) | { ok: false; message: string };

/** A web font the Typography picker offers, with the weights the family has. */
export type FontOption = { family: string; weights: number[] };
export type IconOption = { set: string; icon: string; svg: IconSvg };
export type PhotoOption = {
  id: string;
  description: string;
  thumbUrl: string;
  author: string;
  authorUrl: string;
  sourceUrl: string;
};

/** Fonts, icons and stock photos (P5-5), all through the app's server proxies. */
export type PickerHost = {
  fonts: FontOption[];
  /** The stylesheet that loads these families on the canvas, or null for none. */
  fontCssUrl: (families: string[]) => string | null;
  icons: (query: string) => Promise<Result<{ icons: IconOption[] }>>;
  photos: (query: string) => Promise<Result<{ sample: boolean; photos: PhotoOption[] }>>;
  /** Copies a photo into the project's assets; the asset comes back for `upsertAsset`. */
  importPhoto: (photoId: string) => Promise<Result<{ asset: Asset }>>;
};

export type EditorHost = {
  projectName: string;
  doc: ProjectDocument | null;
  sync: SyncSummary;
  /**
   * Applies one transaction (one undo step). Returns the error if it doesn't apply. A `label`
   * makes it its own History revision with that summary (restores). A `group` joins the
   * previous transaction's undo step when that one had the same group (nudge bursts).
   */
  apply: (ops: Op[], options?: { label?: string; group?: string }) => { message: string } | null;
  undo: () => void;
  redo: () => void;
  /**
   * Set when the plan makes this project read-only (a downgrade left more projects than the
   * plan allows, BILLING §4). The room refuses changes anyway; this says why and where to go.
   */
  readOnly?: { message: string; actionHref: string; actionLabel: string } | null;
  /** Absent where uploads aren't available (tests, previews). */
  assets?: AssetHost;
  /** Absent where image export isn't available. */
  exports?: ExportHost;
  /** Absent where the pickers aren't available (tests, previews). */
  pickers?: PickerHost;
  /** Absent where Preview isn't configured (no usercontent origin). */
  preview?: PreviewHost;
  /**
   * What the plan allows with generated code (BILLING §2). Copy rules are a soft deterrent
   * in Code View; export and push are enforced server-side.
   */
  code?: CodeAccess;
  /** Saves the generated project as a ZIP (Pro, P9-8). */
  downloadCode?: () => Promise<{ ok: true } | { ok: false; message: string }>;
  /** Absent where comments aren't available (tests, previews). */
  comments?: CommentsHost;
  /** Absent where History isn't available (tests, previews). */
  history?: HistoryHost;
  /** Absent where publishing isn't available (tests, previews). */
  publish?: PublishHost;
  /**
   * Injected only by the ZeroCanvas Desktop bridge (P11, `docs/engineering/DESKTOP_AGENTS.md`).
   * Absent in hosted web mode so the in-editor composer stays hidden.
   */
  desktopAgent?: DesktopAgentHost;
};

export type AgentApproval = {
  requestId: string;
  title: string;
  detail?: string;
  canAlwaysAllow: boolean;
};

/** Desktop local-agent orchestration bridge (P11-2). */
export type DesktopAgentHost = {
  providers: readonly ProviderDetectionStatus[];
  /** Runtime-discovered models merged over the static fallback catalog. */
  catalog?: Readonly<Partial<Record<AgentProvider, readonly ModelCatalogEntry[]>>>;
  selection: AgentModelSelection;
  onSelectionChange: (next: AgentModelSelection) => void;
  /** Starred models keyed as `<provider>:<slug>`. */
  favorites?: readonly string[];
  onToggleFavorite?: (modelKey: string) => void;
  usageSnapshots?: readonly ProviderUsageSnapshot[];
  usageLimitRecovery?: UsageLimitRecovery | null;
  onCancelRecovery?: (recoveryId: string) => void;
  running?: boolean;
  /** What the agent is doing in the current turn; null between turns. */
  activity?: AgentActivity | null;
  /** Something the agent may only do if the user allows it; the turn waits for the answer. */
  approval?: AgentApproval | null;
  onRespondApproval?: (requestId: string, decision: AgentApprovalDecision) => void;
  /** Project-scoped ZeroCanvas MCP connection status on Desktop (P11-5). */
  mcpStatus?: DesktopMcpStatus | null;
  /** The approval page is open in the browser and the user has not answered yet. */
  awaitingAccess?: boolean;
  onConnectMcp?: () => void | Promise<void>;
  mcpError?: string | null;
  /** Latest streamed assistant output for the active thread. */
  outputText?: string;
  onSendPrompt: (prompt: string) => void | Promise<void>;
  /** A message that never reached the agent, a new object each time; goes back into the box. */
  unsentPrompt?: { text: string } | null;
  onStopTurn?: () => void;
  onRefreshProviders?: () => void;
};

/** Publishing (P9-2): runs only from a click in the Publish dialog. */
export type PublishHost = {
  link: () => Promise<Result<TempLinkStatus>>;
  /** Puts the current version on the project's temporary link. */
  publishLink: (input: Omit<TempLinkInput, "revisionId">) => Promise<Result<TempLinkStatus>>;
  removeLink: () => Promise<Result<object>>;
  /** Pro: the project's code, in a repository the user owns. */
  github: {
    status: () => Promise<Result<GitHubPublishStatus>>;
    publish: (
      input: Omit<GitHubPublishInput, "revisionId">,
    ) => Promise<Result<GitHubPublishStatus>>;
    connectUrl: string;
    disconnect: () => Promise<Result<object>>;
  };
  /** The site, in the user's own Vercel account. */
  vercel: {
    status: () => Promise<Result<VercelPublishStatus>>;
    publish: (via: VercelPublishInput["via"]) => Promise<Result<VercelPublishStatus>>;
    connectUrl: string;
    disconnect: () => Promise<Result<object>>;
  };
  /** The tab to open the dialog at, when the editor loads. */
  openAt?: "github" | "vercel";
};

/** History (P8-2): revisions recorded by the project room, each with a stored snapshot. */
export type HistoryHost = {
  list: () => Promise<Result<{ revisions: RevisionView[]; limits: HistoryLimits }>>;
  /** Names a revision, or unnames it with null (P8-3; limited by plan, server-side). */
  name: (revisionId: string, name: string | null) => Promise<Result<{ name: string | null }>>;
  /** Saves the current state as a revision and returns its id (to name it). */
  checkpoint: () => Promise<Result<{ revisionId: string }>>;
  /** The document as it was at a revision. */
  document: (revisionId: string) => Promise<Result<{ doc: ProjectDocument }>>;
  /** A new revision was recorded (or the connection came back): refetch. */
  subscribe: (onChange: () => void) => () => void;
};

export type CommentDraft = { body: string; mentions: string[] };

/**
 * Comments (P8-1). Written over HTTP; the app then asks the project room to tell everyone
 * else, whose `subscribe` callback fires so they refetch.
 */
export type CommentsHost = {
  me: CommentMember;
  /** A thread to open first (the `?comment=` link in notification emails). */
  initialThreadId?: string | null;
  list: () => Promise<Result<{ threads: CommentThreadView[]; members: CommentMember[] }>>;
  create: (
    anchor: CommentAnchor,
    draft: CommentDraft,
  ) => Promise<Result<{ thread: CommentThreadView }>>;
  reply: (threadId: string, draft: CommentDraft) => Promise<Result<{ comment: CommentView }>>;
  resolve: (threadId: string, resolved: boolean) => Promise<Result<object>>;
  edit: (
    threadId: string,
    commentId: string,
    draft: CommentDraft,
  ) => Promise<Result<{ comment: CommentView }>>;
  remove: (threadId: string, commentId: string) => Promise<Result<object>>;
  /** Someone else changed comments, or the connection came back: refetch. */
  subscribe: (onChange: () => void) => () => void;
};

export type CodeAccess = { copy: boolean; export: boolean; githubPush: boolean };

/** Preview renders in a sandboxed iframe on the usercontent origin (P5-7). */
export type PreviewHost = {
  /** The usercontent origin, e.g. `https://usercontent.zerocanvas.site`. */
  origin: string;
  /** Opens Preview on this page when the editor loads: a link from an agent (P7-14). */
  openAt?: string;
};
