/**
 * Local transcript token and estimated cost analytics (P11-6, `DESKTOP_AGENTS.md §6.1`).
 *
 * Parses Claude Code and Codex JSONL transcripts on disk (bounded file/size caps) and combines
 * them with live `turn.completed` usage events into per-provider and per-model summaries for
 * desktop Settings → Usage. All parsing stays strictly local; no transcript content leaves the
 * user's machine.
 */
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
};

type ModelPricingPerMillion = {
  match: RegExp;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/** Approximate USD per 1M tokens used when a transcript does not include an explicit cost field. */
const MODEL_PRICING_TABLE: readonly ModelPricingPerMillion[] = [
  { match: /claude.*opus/i, input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: /claude.*sonnet/i, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: /claude.*haiku/i, input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 },
  {
    match: /gpt-5\.3-codex|gpt-5\.2-codex/i,
    input: 2.5,
    output: 10,
    cacheRead: 0.25,
    cacheWrite: 2.5,
  },
  { match: /codex|gpt-5/i, input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2 },
  { match: /o3|o4-mini/i, input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 1.1 },
];

const FALLBACK_PRICING = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

export function estimateTurnCostUsd(model: string, usage: TurnTokenUsage): number {
  if (
    typeof usage.estimatedCostUsd === "number" &&
    Number.isFinite(usage.estimatedCostUsd) &&
    usage.estimatedCostUsd >= 0
  ) {
    return roundUsd(usage.estimatedCostUsd);
  }
  const pricing = MODEL_PRICING_TABLE.find((p) => p.match.test(model)) ?? FALLBACK_PRICING;
  const inputCost = (usage.inputTokens / 1_000_000) * pricing.input;
  const outputCost = (usage.outputTokens / 1_000_000) * pricing.output;
  const cacheReadCost = ((usage.cacheReadTokens ?? 0) / 1_000_000) * pricing.cacheRead;
  const cacheWriteCost = ((usage.cacheWriteTokens ?? 0) / 1_000_000) * pricing.cacheWrite;
  return roundUsd(inputCost + outputCost + cacheReadCost + cacheWriteCost);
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

/**
 * Extracts token usage from a single JSON object emitted in a provider CLI stream or JSONL
 * transcript. Returns `null` if the payload does not contain token counts.
 */
export function extractTurnTokenUsage(payload: Record<string, unknown>): TurnTokenUsage | null {
  const usageObj =
    payload.usage && typeof payload.usage === "object"
      ? (payload.usage as Record<string, unknown>)
      : payload.message &&
          typeof payload.message === "object" &&
          (payload.message as Record<string, unknown>).usage &&
          typeof (payload.message as Record<string, unknown>).usage === "object"
        ? ((payload.message as Record<string, unknown>).usage as Record<string, unknown>)
        : null;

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

  return {
    provider,
    model,
    ...(options.instanceId ? { instanceId: options.instanceId } : {}),
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
    estimatedCostUsd: estimateTurnCostUsd(model, usage),
    ...(timestamp ? { timestamp } : {}),
  };
}

export type ScanTranscriptOptions = {
  instanceId?: ProviderInstanceId;
  maxFiles?: number;
  maxBytesPerFile?: number;
  maxDepth?: number;
};

/**
 * Recursively scans `.jsonl` transcript files under `rootDir` with strict file, depth, and byte
 * bounds. Never throws if the directory is missing or unreadable.
 */
export function scanTranscriptDirectory(
  rootDir: string,
  provider: AgentProvider,
  options: ScanTranscriptOptions = {},
): TranscriptUsageRecord[] {
  const maxFiles = options.maxFiles ?? 200;
  const maxBytesPerFile = options.maxBytesPerFile ?? 4 * 1024 * 1024;
  const maxDepth = options.maxDepth ?? 4;

  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };

  walk(rootDir, 0);

  const records: TranscriptUsageRecord[] = [];
  for (const filePath of files) {
    try {
      const st = statSync(filePath);
      if (st.size === 0 || st.size > maxBytesPerFile) continue;
      const content = readFileSync(filePath, "utf8");
      for (const line of content.split(/\r?\n/)) {
        const rec = parseTranscriptLine(provider, line, { instanceId: options.instanceId });
        if (rec) records.push(rec);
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
};

export class TokenAnalyticsTracker {
  private readonly sources: TranscriptSource[];
  private scannedRecords: TranscriptUsageRecord[] = [];
  private readonly liveRecords: TranscriptUsageRecord[] = [];
  private hasScanned = false;

  constructor(options: TokenAnalyticsTrackerOptions = {}) {
    if (options.sources) {
      this.sources = [...options.sources];
    } else if (options.disableDefaultSources) {
      this.sources = [];
    } else {
      const home = homedir();
      this.sources = [
        { provider: "claudeAgent", dir: join(home, ".claude", "projects") },
        { provider: "codex", dir: join(home, ".codex", "sessions") },
      ];
    }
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
  }

  refresh(): DesktopTokenAnalyticsSummary {
    const next: TranscriptUsageRecord[] = [];
    for (const src of this.sources) {
      next.push(...scanTranscriptDirectory(src.dir, src.provider, { instanceId: src.instanceId }));
    }
    this.scannedRecords = next;
    this.hasScanned = true;
    return this.getSummary();
  }

  getSummary(): DesktopTokenAnalyticsSummary {
    if (!this.hasScanned) {
      return this.refresh();
    }
    return aggregateTokenAnalytics([...this.scannedRecords, ...this.liveRecords]);
  }
}
