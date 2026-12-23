/**
 * Local transcript token and estimated cost analytics (P11-6, `DESKTOP_AGENTS.md §6.1`).
 *
 * Parses Claude Code and Codex JSONL transcripts on disk (bounded file/size caps) and combines
 * them with live `turn.completed` usage events into per-provider and per-model summaries for
 * desktop Settings → Usage. All parsing stays strictly local; no transcript content leaves the
 * user's machine.
 */
import { createReadStream, type Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  type AgentProvider,
  type DesktopTokenAnalyticsSummary,
  desktopTokenAnalyticsSummarySchema,
  type ModelTokenAnalytics,
  type ProviderInstanceId,
  type ProviderTokenAnalytics,
  type TokenUsageTotals,
  type TurnTokenUsage,
} from "@zerocanvas/protocol";

export type TranscriptUsageRecord = {
  provider: AgentProvider;
  model: string;
  instanceId?: ProviderInstanceId;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  timestamp?: string;
  /** Same for every line of one model response, so its usage is counted once. */
  responseId?: string;
};

/** USD per 1M tokens. A 5-minute cache write costs 1.25x the input price, a one-hour write 2x. */
type ModelPricing = {
  match: RegExp;
  input: number;
  output: number;
  cacheRead: number;
  /** "Fast mode" doubles every price of these models. */
  fastMode?: boolean;
};

/**
 * Public API list prices, checked 2026-12-24. First match wins, so exact versions come before the
 * family's current price, which also covers aliases such as `opus`.
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://developers.openai.com/api/docs/pricing
 */
const MODEL_PRICING_TABLE: readonly ModelPricing[] = [
  { match: /fable-5-1/i, input: 10, output: 50, cacheRead: 0.25 },
  { match: /fable-5(-\d{8})?$/i, input: 10, output: 50, cacheRead: 1 },
  { match: /fable/i, input: 8, output: 40, cacheRead: 0.2, fastMode: true },
  { match: /opus-4(-[01])?(-\d{8})?$/i, input: 15, output: 75, cacheRead: 1.5 },
  { match: /opus-4/i, input: 5, output: 25, cacheRead: 0.5 },
  { match: /opus-5(-\d{8})?$/i, input: 5, output: 25, cacheRead: 0.5, fastMode: true },
  { match: /opus/i, input: 4, output: 20, cacheRead: 0.2, fastMode: true },
  { match: /sonnet-4/i, input: 3, output: 15, cacheRead: 0.3 },
  { match: /sonnet-5(-\d{8})?$/i, input: 2, output: 10, cacheRead: 0.2 },
  { match: /sonnet/i, input: 2, output: 10, cacheRead: 0.1 },
  { match: /haiku-4/i, input: 1, output: 5, cacheRead: 0.1 },
  { match: /gpt-6/i, input: 10, output: 50, cacheRead: 1 },
  { match: /gpt-5\.[23]-codex/i, input: 1.75, output: 14, cacheRead: 0.175 },
  { match: /codex|gpt-5/i, input: 2, output: 8, cacheRead: 0.2 },
  { match: /o3|o4-mini/i, input: 1.1, output: 4.4, cacheRead: 0.275 },
];

/** Haiku 5.5 costs five times as much for a prompt over 100k tokens, cached tokens included. */
const HAIKU_PRICING = { input: 0.1, output: 0.5, cacheRead: 0.01 };
const HAIKU_LONG_PRICING = { input: 0.5, output: 2.5, cacheRead: 0.05 };
const HAIKU_LONG_PROMPT_TOKENS = 100_000;

const FALLBACK_PRICING = { input: 3, output: 15, cacheRead: 0.3 };

/** What a transcript says about price that a plain token count doesn't. */
type PricingDetail = { oneHourCacheWriteTokens?: number; fast?: boolean };

function pricingFor(model: string, promptTokens: number): Omit<ModelPricing, "match"> {
  // Claude Code marks its long-context variants, for example `claude-opus-5-5[1m]`.
  const name = model.replace(/\[[^\]]*\]$/, "");
  const listed = MODEL_PRICING_TABLE.find((p) => p.match.test(name));
  if (listed) return listed;
  if (/haiku/i.test(name)) {
    return promptTokens > HAIKU_LONG_PROMPT_TOKENS ? HAIKU_LONG_PRICING : HAIKU_PRICING;
  }
  return FALLBACK_PRICING;
}

export function estimateTurnCostUsd(
  model: string,
  usage: TurnTokenUsage,
  detail: PricingDetail = {},
): number {
  if (
    typeof usage.estimatedCostUsd === "number" &&
    Number.isFinite(usage.estimatedCostUsd) &&
    usage.estimatedCostUsd >= 0
  ) {
    return roundUsd(usage.estimatedCostUsd);
  }
  const cacheRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  const oneHourWrite = Math.min(detail.oneHourCacheWriteTokens ?? 0, cacheWrite);
  const pricing = pricingFor(model, usage.inputTokens + cacheRead + cacheWrite);
  const cost =
    (usage.inputTokens * pricing.input +
      usage.outputTokens * pricing.output +
      cacheRead * pricing.cacheRead +
      (cacheWrite - oneHourWrite) * pricing.input * 1.25 +
      oneHourWrite * pricing.input * 2) /
    1_000_000;
  return roundUsd(detail.fast && pricing.fastMode ? cost * 2 : cost);
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function toNonNegInt(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return 0;
  return Math.floor(raw);
}

function toValidIso(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function toNonNegNumber(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
}

function asObject(raw: unknown): Record<string, unknown> | null {
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

function usageObjectOf(payload: Record<string, unknown>): Record<string, unknown> | null {
  return asObject(payload.usage) ?? asObject(asObject(payload.message)?.usage);
}

function pricingDetailOf(payload: Record<string, unknown>): PricingDetail {
  const usageObj = usageObjectOf(payload);
  return {
    oneHourCacheWriteTokens: toNonNegInt(
      asObject(usageObj?.cache_creation)?.ephemeral_1h_input_tokens,
    ),
    fast: usageObj?.speed === "fast",
  };
}

/**
 * Extracts token usage from a single JSON object emitted in a provider CLI stream or JSONL
 * transcript. Returns `null` if the payload does not contain token counts.
 */
export function extractTurnTokenUsage(payload: Record<string, unknown>): TurnTokenUsage | null {
  const usageObj = usageObjectOf(payload);
  if (!usageObj) return null;

  const inputTokens = toNonNegInt(usageObj.input_tokens ?? usageObj.inputTokens);
  const outputTokens = toNonNegInt(usageObj.output_tokens ?? usageObj.outputTokens);
  const cacheReadTokens = toNonNegInt(
    usageObj.cache_read_input_tokens ?? usageObj.cached_input_tokens ?? usageObj.cacheReadTokens,
  );
  const cacheWriteTokens = toNonNegInt(
    usageObj.cache_creation_input_tokens ?? usageObj.cacheWriteTokens,
  );

  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) {
    return null;
  }

  const explicitCost = toNonNegNumber(
    payload.total_cost_usd ??
      payload.costUSD ??
      payload.estimatedCostUsd ??
      usageObj.cost_usd ??
      usageObj.estimatedCostUsd,
  );

  return {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    ...(explicitCost !== undefined ? { estimatedCostUsd: roundUsd(explicitCost) } : {}),
  };
}

/** Parses one JSONL transcript line into a normalized `TranscriptUsageRecord`. */
export function parseTranscriptLine(
  provider: AgentProvider,
  line: string,
  options: { fallbackModel?: string; instanceId?: ProviderInstanceId } = {},
): TranscriptUsageRecord | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  let usage = extractTurnTokenUsage(obj);
  let modelRaw: unknown =
    obj.model ??
    (obj.message && typeof obj.message === "object"
      ? (obj.message as Record<string, unknown>).model
      : undefined);

  // Support Codex `event_msg` (`payload.type === "token_count"`) transcript entries.
  if (!usage && obj.type === "event_msg" && obj.payload && typeof obj.payload === "object") {
    const inner = obj.payload as Record<string, unknown>;
    if (inner.type === "token_count" && inner.info && typeof inner.info === "object") {
      const info = inner.info as Record<string, unknown>;
      const lastUsage =
        info.last_token_usage && typeof info.last_token_usage === "object"
          ? (info.last_token_usage as Record<string, unknown>)
          : null;
      if (lastUsage) {
        usage = extractTurnTokenUsage({ usage: lastUsage, total_cost_usd: inner.total_cost_usd });
        modelRaw = modelRaw ?? inner.model ?? info.model;
      }
    }
  }

  if (!usage) return null;

  const model =
    typeof modelRaw === "string" && modelRaw.trim().length > 0
      ? modelRaw.trim().slice(0, 128)
      : (options.fallbackModel ?? `${provider}-unknown`);

  const timestamp = toValidIso(obj.timestamp ?? obj.createdAt ?? obj.created_at);
  const messageId = asObject(obj.message)?.id;
  const responseId =
    typeof messageId === "string" ? `${messageId}:${String(obj.requestId ?? "")}` : undefined;

  return {
    provider,
    model,
    ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    estimatedCostUsd: estimateTurnCostUsd(model, usage, pricingDetailOf(obj)),
    ...(timestamp ? { timestamp } : {}),
    ...(responseId ? { responseId } : {}),
  };
}

export type ScanTranscriptOptions = {
  instanceId?: ProviderInstanceId;
  maxFiles?: number;
  maxBytesPerFile?: number;
  maxDepth?: number;
  /** Only sessions that ran inside this folder. */
  workspacesDir?: string;
  /** Skips files last written before this time (epoch ms). */
  since?: number;
  /** What earlier scans of this folder read; unchanged files are taken from here. */
  cache?: TranscriptCache;
};

type TranscriptFile = { path: string; modified: number; size: number };

/** A file's records as last read, or `null` for a session outside `workspacesDir`. */
export type TranscriptCache = Map<
  string,
  { modified: number; size: number; records: TranscriptUsageRecord[] | null }
>;

/** Claude Code names a session's folder after its working directory, with `-` for each symbol. */
function claudeFolderPrefix(workspacesDir: string): string {
  return `${workspacesDir.replace(/[^A-Za-z0-9]/g, "-")}-`.toLowerCase();
}

/** The working directory a Codex session recorded at the start of its first line. */
async function codexSessionCwd(filePath: string): Promise<string | null> {
  const file = await open(filePath, "r");
  try {
    const head = Buffer.alloc(16 * 1024);
    const { bytesRead } = await file.read(head, 0, head.length, 0);
    const match = /"cwd":("(?:[^"\\]|\\.)*")/.exec(head.toString("utf8", 0, bytesRead));
    return match?.[1] ? (JSON.parse(match[1]) as string) : null;
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

/** A file's lines, read in small pieces so the runtime can serve other work in between. */
async function* linesOf(filePath: string): AsyncGenerator<string> {
  let partial: string[] = [];
  for await (const chunk of createReadStream(filePath, { encoding: "utf8" })) {
    const [first = "", ...rest] = (chunk as string).split("\n");
    partial.push(first);
    for (const next of rest) {
      yield partial.join("");
      partial = [next];
    }
  }
  yield partial.join("");
}

async function readTranscript(
  filePath: string,
  provider: AgentProvider,
  options: ScanTranscriptOptions,
): Promise<TranscriptUsageRecord[] | null> {
  if (options.workspacesDir && provider === "codex") {
    const cwd = await codexSessionCwd(filePath);
    if (!cwd || !isInside(options.workspacesDir, cwd)) return null;
  }
  const records: TranscriptUsageRecord[] = [];
  for await (const line of linesOf(filePath)) {
    // Every usage field names its tokens; most lines are long and have none, so don't parse them.
    if (!line.includes("okens")) continue;
    const rec = parseTranscriptLine(provider, line, { instanceId: options.instanceId });
    if (rec) records.push(rec);
  }
  return records;
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

/**
 * Recursively scans `.jsonl` transcript files under `rootDir`, newest first, with strict file,
 * depth, and byte bounds. Never throws if the directory is missing or unreadable.
 */
export async function scanTranscriptDirectory(
  rootDir: string,
  provider: AgentProvider,
  options: ScanTranscriptOptions = {},
): Promise<TranscriptUsageRecord[]> {
  const maxFiles = options.maxFiles ?? 500;
  // A long session passes 4 MB easily; the files left out used to be the most used ones.
  const maxBytesPerFile = options.maxBytesPerFile ?? 64 * 1024 * 1024;
  const maxDepth = options.maxDepth ?? 4;
  const { workspacesDir, since = 0, cache } = options;
  const folderPrefix =
    workspacesDir && provider === "claudeAgent" ? claudeFolderPrefix(workspacesDir) : null;

  const files: TranscriptFile[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (depth === 0 && folderPrefix && !entry.name.toLowerCase().startsWith(folderPrefix)) {
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const st = await stat(full);
          if (st.size === 0 || st.size > maxBytesPerFile || st.mtimeMs < since) continue;
          files.push({ path: full, modified: st.mtimeMs, size: st.size });
        } catch {
          // Removed since the folder was listed.
        }
      }
    }
  };

  await walk(rootDir, 0);
  files.sort((a, b) => b.modified - a.modified);
  if (cache) {
    const listed = new Set(files.map((file) => file.path));
    for (const path of cache.keys()) if (!listed.has(path)) cache.delete(path);
  }

  const records: TranscriptUsageRecord[] = [];
  const seen = new Set<string>();
  let read = 0;
  for (const { path, modified, size } of files) {
    if (read >= maxFiles) break;
    try {
      const known = cache?.get(path);
      const fromFile =
        known && known.modified === modified && known.size === size
          ? known.records
          : await readTranscript(path, provider, options);
      cache?.set(path, { modified, size, records: fromFile });
      if (!fromFile) continue;
      read += 1;
      for (const rec of fromFile) {
        // One response is written once per content block, and copied into resumed sessions.
        if (rec.responseId) {
          if (seen.has(rec.responseId)) continue;
          seen.add(rec.responseId);
        }
        records.push(rec);
      }
    } catch {
      // Skip unreadable files without failing the rest of the scan.
    }
  }
  return records;
}

function emptyCounters(): TokenUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    turnCount: 0,
  };
}

function addToCounters(target: TokenUsageTotals, rec: TranscriptUsageRecord): void {
  const tokens = rec.inputTokens + rec.outputTokens + rec.cacheReadTokens + rec.cacheWriteTokens;
  target.inputTokens += rec.inputTokens;
  target.outputTokens += rec.outputTokens;
  target.cacheReadTokens += rec.cacheReadTokens;
  target.cacheWriteTokens += rec.cacheWriteTokens;
  target.totalTokens += tokens;
  target.estimatedCostUsd = roundUsd(target.estimatedCostUsd + rec.estimatedCostUsd);
  target.turnCount += 1;
}

export function aggregateTokenAnalytics(
  records: readonly TranscriptUsageRecord[],
  updatedAt: string = new Date().toISOString(),
  periodDays?: number,
): DesktopTokenAnalyticsSummary {
  const totals = emptyCounters();
  const byProviderMap = new Map<AgentProvider, ProviderTokenAnalytics>();
  const byModelMap = new Map<string, ModelTokenAnalytics>();

  for (const rec of records) {
    addToCounters(totals, rec);

    let provEntry = byProviderMap.get(rec.provider);
    if (!provEntry) {
      provEntry = { provider: rec.provider, ...emptyCounters() };
      byProviderMap.set(rec.provider, provEntry);
    }
    addToCounters(provEntry, rec);

    const modelKey = `${rec.provider}:${rec.instanceId ?? ""}:${rec.model}`;
    let modelEntry = byModelMap.get(modelKey);
    if (!modelEntry) {
      modelEntry = {
        provider: rec.provider,
        model: rec.model,
        ...(rec.instanceId ? { instanceId: rec.instanceId } : {}),
        ...emptyCounters(),
        ...(rec.timestamp ? { lastUsedAt: rec.timestamp } : {}),
      };
      byModelMap.set(modelKey, modelEntry);
    }
    addToCounters(modelEntry, rec);
    if (rec.timestamp && (!modelEntry.lastUsedAt || rec.timestamp > modelEntry.lastUsedAt)) {
      modelEntry.lastUsedAt = rec.timestamp;
    }
  }

  const byProvider = [...byProviderMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const byModel = [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  return desktopTokenAnalyticsSummarySchema.parse({
    totals,
    byProvider,
    byModel,
    updatedAt,
    ...(periodDays ? { periodDays } : {}),
  });
}

export type TranscriptSource = {
  provider: AgentProvider;
  dir: string;
  instanceId?: ProviderInstanceId;
};

export type TokenAnalyticsTrackerOptions = {
  sources?: readonly TranscriptSource[];
  /** Disable scanning default `~/.claude/projects` & `~/.codex/sessions` (useful in tests). */
  disableDefaultSources?: boolean;
  /**
   * The folder ZeroCanvas runs its agents in. When set, only sessions from there count: the same
   * transcripts also hold everything else the user does with Claude Code and Codex.
   */
  workspacesDir?: string;
};

const PERIOD_DAYS = 30;

export class TokenAnalyticsTracker {
  private readonly sources: (TranscriptSource & { cache: TranscriptCache })[];
  private scannedRecords: TranscriptUsageRecord[] = [];
  private liveRecords: TranscriptUsageRecord[] = [];
  private hasScanned = false;
  private scan: Promise<void> | null = null;
  /** Something was asked for or recorded that the running scan may have missed. */
  private rescan = false;
  private readonly workspacesDir: string | undefined;

  constructor(options: TokenAnalyticsTrackerOptions = {}) {
    this.workspacesDir = options.workspacesDir;
    const home = homedir();
    const defaults: TranscriptSource[] = options.disableDefaultSources
      ? []
      : [
          { provider: "claudeAgent", dir: join(home, ".claude", "projects") },
          { provider: "codex", dir: join(home, ".codex", "sessions") },
        ];
    this.sources = (options.sources ?? defaults).map((src) => ({ ...src, cache: new Map() }));
  }

  recordTurnUsage(input: {
    provider: AgentProvider;
    model: string;
    instanceId?: ProviderInstanceId;
    usage: TurnTokenUsage;
    timestamp?: string;
  }): void {
    this.liveRecords.push({
      provider: input.provider,
      model: input.model,
      ...(input.instanceId ? { instanceId: input.instanceId } : {}),
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      cacheReadTokens: input.usage.cacheReadTokens ?? 0,
      cacheWriteTokens: input.usage.cacheWriteTokens ?? 0,
      estimatedCostUsd: estimateTurnCostUsd(input.model, input.usage),
      timestamp: input.timestamp ?? new Date().toISOString(),
    });
    this.rescan = true;
  }

  /** Reads what changed on disk. Calls made during a scan share it. */
  async refresh(): Promise<DesktopTokenAnalyticsSummary> {
    this.rescan = true;
    this.scan ??= this.scanSources().finally(() => {
      this.scan = null;
    });
    await this.scan;
    return this.summarize();
  }

  /** The totals so far; only the first call waits for a scan. */
  async getSummary(): Promise<DesktopTokenAnalyticsSummary> {
    return this.hasScanned ? this.summarize() : this.refresh();
  }

  private async scanSources(): Promise<void> {
    // Again if a turn finished meanwhile, so it isn't counted from both places or from neither.
    // Another pass only reads the files that changed.
    while (this.rescan) {
      this.rescan = false;
      const since = periodStart();
      const records: TranscriptUsageRecord[] = [];
      for (const { dir, provider, instanceId, cache } of this.sources) {
        const { workspacesDir } = this;
        const options = { instanceId, workspacesDir, since, cache };
        for (const rec of await scanTranscriptDirectory(dir, provider, options)) records.push(rec);
      }
      this.scannedRecords = records;
    }
    // The agent has written these turns to the transcripts just read.
    const scanned = new Set(this.sources.map((src) => src.provider));
    this.liveRecords = this.liveRecords.filter((rec) => !scanned.has(rec.provider));
    this.hasScanned = true;
  }

  private summarize(): DesktopTokenAnalyticsSummary {
    const since = periodStart();
    return aggregateTokenAnalytics(
      [...this.scannedRecords, ...this.liveRecords].filter(
        (rec) => !rec.timestamp || Date.parse(rec.timestamp) >= since,
      ),
      undefined,
      this.workspacesDir ? PERIOD_DAYS : undefined,
    );
  }
}

function periodStart(): number {
  return Date.now() - PERIOD_DAYS * 24 * 60 * 60 * 1000;
}
