import { formatContextBar } from "./context-radar.js"

export interface ModelPricing {
  /** USD per 1M input tokens */
  readonly inputPerM: number
  /** USD per 1M output tokens */
  readonly outputPerM: number
  /** USD per 1M cached input tokens (optional, defaults to 0.25x input) */
  readonly cachedInputPerM?: number
  readonly free?: boolean
}

export interface ContextBreakdownInput {
  readonly systemTokens: number
  readonly toolsTokens: number
  readonly activeToolCount: number
  readonly lowTpmMode?: boolean
  readonly savedByLowTpmTokens?: number
  readonly mapTokens?: number
  readonly pinnedTokens?: number
  readonly memoryTokens?: number
  readonly memoryMaxTokens?: number
  readonly mcpTokens?: number
  readonly historyMessages?: ReadonlyArray<{ readonly label: string; readonly tokens: number }>
  readonly attachmentTokens?: number
  readonly contextLimit?: number
  readonly providerId?: string
  readonly tpmLimit?: number
}

export interface ContextBreakdownReport {
  readonly categories: {
    readonly system: number
    readonly tools: number
    readonly mapAndPins: number
    readonly memory: number
    readonly mcp: number
    readonly history: number
    readonly attachments: number
  }
  readonly totalTokens: number
  readonly contextLimit: number
  readonly contextPercent: number
  readonly activeToolCount: number
  readonly lowTpmMode: boolean
  readonly savedByLowTpmTokens: number
  readonly heaviestItem: { readonly label: string; readonly tokens: number } | null
  readonly tpmGauge: {
    readonly applicable: boolean
    readonly limit: number
    readonly estimatedRequest: number
    readonly status: "SAFE" | "WARNING" | "EXCEEDED"
  }
}

export interface UsageTurnRecord {
  readonly modelId: string
  readonly providerId?: string
  readonly agent?: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cachedInputTokens?: number
  readonly reasoningTokens?: number
  readonly ttftMs?: number
  readonly durationMs?: number
}

export interface SessionCostSummary {
  readonly turns: number
  readonly totalInputTokens: number
  readonly totalOutputTokens: number
  readonly totalCachedTokens: number
  readonly totalReasoningTokens: number
  readonly cacheHitRatePercent: number
  readonly totalCostUsd: number | null // null if all models unknown pricing
  readonly savedByCacheUsd: number
  readonly hasUnknownPricing: boolean
  readonly avgTtftMs: number
  readonly avgTokPerSec: number
  readonly budgetUsd: number | null
  readonly budgetExceeded: boolean
  readonly byModel: ReadonlyArray<{
    readonly modelId: string
    readonly turns: number
    readonly inputTokens: number
    readonly outputTokens: number
    readonly costLabel: string
  }>
}

/** Local pricing catalog (USD per 1M tokens). Unknown models honestly return null ("n/a"). */
const PRICING_CATALOG: ReadonlyArray<{ readonly pattern: RegExp; readonly pricing: ModelPricing }> = [
  { pattern: /:free$/i, pricing: { inputPerM: 0, outputPerM: 0, free: true } },
  { pattern: /\b(?:ollama|vllm|lmstudio|local)\b/i, pricing: { inputPerM: 0, outputPerM: 0, free: true } },
  { pattern: /claude-3[.-]7-sonnet|claude-sonnet-4/i, pricing: { inputPerM: 3.0, outputPerM: 15.0, cachedInputPerM: 0.3 } },
  { pattern: /claude-3[.-]5-haiku|claude-haiku/i, pricing: { inputPerM: 0.8, outputPerM: 4.0, cachedInputPerM: 0.08 } },
  { pattern: /claude-opus-4|claude-3-opus/i, pricing: { inputPerM: 15.0, outputPerM: 75.0, cachedInputPerM: 1.5 } },
  { pattern: /gpt-4o-mini/i, pricing: { inputPerM: 0.15, outputPerM: 0.6, cachedInputPerM: 0.075 } },
  { pattern: /gpt-4o\b/i, pricing: { inputPerM: 2.5, outputPerM: 10.0, cachedInputPerM: 1.25 } },
  { pattern: /gpt-4\.1-mini/i, pricing: { inputPerM: 0.4, outputPerM: 1.6, cachedInputPerM: 0.1 } },
  { pattern: /gpt-4\.1\b/i, pricing: { inputPerM: 2.0, outputPerM: 8.0, cachedInputPerM: 0.5 } },
  { pattern: /o3-mini|o4-mini/i, pricing: { inputPerM: 1.1, outputPerM: 4.4, cachedInputPerM: 0.275 } },
  { pattern: /gemini-2\.5-pro/i, pricing: { inputPerM: 1.25, outputPerM: 10.0, cachedInputPerM: 0.31 } },
  { pattern: /gemini-2\.5-flash|gemini-2\.0-flash/i, pricing: { inputPerM: 0.15, outputPerM: 0.6, cachedInputPerM: 0.0375 } },
  { pattern: /deepseek-chat|deepseek-v3/i, pricing: { inputPerM: 0.27, outputPerM: 1.1, cachedInputPerM: 0.07 } },
  { pattern: /deepseek-reasoner|deepseek-r1/i, pricing: { inputPerM: 0.55, outputPerM: 2.19, cachedInputPerM: 0.14 } },
  { pattern: /llama-3\.3-70b|qwen\/qwen3/i, pricing: { inputPerM: 0.59, outputPerM: 0.79 } },
]

export function lookupModelPricing(modelId: string, providerId?: string): ModelPricing | null {
  const combined = `${providerId ?? ""}/${modelId}`.toLowerCase()
  if (
    providerId?.toLowerCase() === "ollama" ||
    providerId?.toLowerCase() === "vllm" ||
    providerId?.toLowerCase() === "lmstudio" ||
    modelId.toLowerCase().endsWith(":free")
  ) {
    return { inputPerM: 0, outputPerM: 0, free: true }
  }
  for (const entry of PRICING_CATALOG) {
    if (entry.pattern.test(combined) || entry.pattern.test(modelId)) {
      return entry.pricing
    }
  }
  return null
}

export function estimateTurnCostUsd(record: UsageTurnRecord): {
  readonly costUsd: number | null
  readonly savedByCacheUsd: number
  readonly label: string
} {
  const pricing = lookupModelPricing(record.modelId, record.providerId)
  if (!pricing) return { costUsd: null, savedByCacheUsd: 0, label: "n/a" }
  if (pricing.free) return { costUsd: 0, savedByCacheUsd: 0, label: "FREE" }

  const cached = Math.min(record.inputTokens, Math.max(0, record.cachedInputTokens ?? 0))
  const uncached = Math.max(0, record.inputTokens - cached)
  const cachedRate = pricing.cachedInputPerM ?? pricing.inputPerM * 0.25

  const inputCost = (uncached / 1_000_000) * pricing.inputPerM + (cached / 1_000_000) * cachedRate
  const outputCost = ((record.outputTokens + (record.reasoningTokens ?? 0)) / 1_000_000) * pricing.outputPerM
  const total = inputCost + outputCost
  const saved = (cached / 1_000_000) * Math.max(0, pricing.inputPerM - cachedRate)

  return {
    costUsd: total,
    savedByCacheUsd: saved,
    label: `~$${total.toFixed(4)}`,
  }
}

export function computeContextBreakdown(input: ContextBreakdownInput): ContextBreakdownReport {
  const system = Math.max(0, Math.round(input.systemTokens))
  const tools = Math.max(0, Math.round(input.toolsTokens))
  const mapAndPins = Math.max(0, Math.round((input.mapTokens ?? 0) + (input.pinnedTokens ?? 0)))
  const memory = Math.max(0, Math.round(input.memoryTokens ?? 0))
  const mcp = Math.max(0, Math.round(input.mcpTokens ?? 0))
  const attachments = Math.max(0, Math.round(input.attachmentTokens ?? 0))

  const historyItems = input.historyMessages ?? []
  let history = 0
  let heaviestItem: { readonly label: string; readonly tokens: number } | null = null
  for (const item of historyItems) {
    const t = Math.max(0, Math.round(item.tokens))
    history += t
    if (!heaviestItem || t > heaviestItem.tokens) {
      heaviestItem = { label: item.label, tokens: t }
    }
  }

  const totalTokens = system + tools + mapAndPins + memory + mcp + history + attachments
  const contextLimit = Math.max(1, input.contextLimit ?? 128_000)
  const contextPercent = Math.round((totalTokens / contextLimit) * 1000) / 10

  const isLowTpmProvider = (input.providerId ?? "").toLowerCase() === "groq" || Boolean(input.tpmLimit) || Boolean(input.lowTpmMode)
  const tpmLimit = input.tpmLimit ?? 7_000
  const tpmStatus: "SAFE" | "WARNING" | "EXCEEDED" =
    totalTokens > tpmLimit ? "EXCEEDED" : totalTokens >= tpmLimit * 0.75 ? "WARNING" : "SAFE"

  return {
    categories: { system, tools, mapAndPins, memory, mcp, history, attachments },
    totalTokens,
    contextLimit,
    contextPercent,
    activeToolCount: input.activeToolCount,
    lowTpmMode: Boolean(input.lowTpmMode),
    savedByLowTpmTokens: Math.max(0, Math.round(input.savedByLowTpmTokens ?? 0)),
    heaviestItem,
    tpmGauge: {
      applicable: isLowTpmProvider,
      limit: tpmLimit,
      estimatedRequest: totalTokens,
      status: tpmStatus,
    },
  }
}

export class SessionCostTracker {
  private readonly records: UsageTurnRecord[] = []
  private budgetUsd: number | null = null

  record(turn: UsageTurnRecord): void {
    this.records.push(turn)
  }

  setBudget(usd: number | null): void {
    this.budgetUsd = usd !== null && Number.isFinite(usd) && usd > 0 ? usd : null
  }

  getBudget(): number | null {
    return this.budgetUsd
  }

  reset(): void {
    this.records.length = 0
  }

  getSummary(): SessionCostSummary {
    let totalInput = 0
    let totalOutput = 0
    let totalCached = 0
    let totalReasoning = 0
    let totalCostKnown = 0
    let savedByCache = 0
    let knownCount = 0
    let hasUnknown = false
    let ttftSum = 0
    let ttftCount = 0
    let tokSecSum = 0
    let tokSecCount = 0

    const modelMap = new Map<string, { turns: number; inTok: number; outTok: number; cost: number | null; free: boolean }>()

    for (const r of this.records) {
      totalInput += r.inputTokens
      totalOutput += r.outputTokens
      totalCached += r.cachedInputTokens ?? 0
      totalReasoning += r.reasoningTokens ?? 0
      if (typeof r.ttftMs === "number" && r.ttftMs > 0) {
        ttftSum += r.ttftMs
        ttftCount++
      }
      if (typeof r.durationMs === "number" && r.durationMs > 0 && r.outputTokens > 0) {
        tokSecSum += r.outputTokens / (r.durationMs / 1000)
        tokSecCount++
      }

      const est = estimateTurnCostUsd(r)
      if (est.costUsd === null) {
        hasUnknown = true
      } else {
        knownCount++
        totalCostKnown += est.costUsd
        savedByCache += est.savedByCacheUsd
      }

      const key = r.agent ? `${r.modelId} (${r.agent})` : r.modelId
      const existing = modelMap.get(key) ?? { turns: 0, inTok: 0, outTok: 0, cost: est.costUsd === null ? null : 0, free: est.label === "FREE" }
      existing.turns++
      existing.inTok += r.inputTokens
      existing.outTok += r.outputTokens
      if (est.costUsd === null) {
        existing.cost = null
      } else if (existing.cost !== null) {
        existing.cost += est.costUsd
      }
      modelMap.set(key, existing)
    }

    const cacheHitRatePercent = totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0
    const totalCostUsd = knownCount === 0 && hasUnknown ? null : totalCostKnown
    const budgetExceeded = this.budgetUsd !== null && totalCostUsd !== null && totalCostUsd >= this.budgetUsd

    const byModel = [...modelMap.entries()].map(([modelId, st]) => ({
      modelId,
      turns: st.turns,
      inputTokens: st.inTok,
      outputTokens: st.outTok,
      costLabel: st.free ? "FREE" : st.cost === null ? "n/a" : `~$${st.cost.toFixed(4)}`,
    }))

    return {
      turns: this.records.length,
      totalInputTokens: totalInput,
      totalOutputTokens: totalOutput,
      totalCachedTokens: totalCached,
      totalReasoningTokens: totalReasoning,
      cacheHitRatePercent,
      totalCostUsd,
      savedByCacheUsd: savedByCache,
      hasUnknownPricing: hasUnknown,
      avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : 0,
      avgTokPerSec: tokSecCount > 0 ? Math.round((tokSecSum / tokSecCount) * 10) / 10 : 0,
      budgetUsd: this.budgetUsd,
      budgetExceeded,
      byModel,
    }
  }
}

let globalTracker: SessionCostTracker | null = null

export function getSessionCostTracker(): SessionCostTracker {
  if (!globalTracker) globalTracker = new SessionCostTracker()
  return globalTracker
}

export function formatCostReport(breakdown: ContextBreakdownReport, summary: SessionCostSummary): string {
  const c = breakdown.categories
  const total = Math.max(1, breakdown.totalTokens)
  const pct = (n: number) => `${Math.round((n / total) * 100)}%`.padStart(4)
  const bar = (n: number) => formatContextBar((n / total) * 100, 12)

  const lines = [
    "MitsuCode /cost — Context X-Ray & Session Cost",
    "==============================================",
    `Context Window : ${formatContextBar(breakdown.contextPercent, 16)} ${breakdown.contextPercent}% (${breakdown.totalTokens.toLocaleString()} / ${breakdown.contextLimit.toLocaleString()} tok)`,
  ]

  if (breakdown.tpmGauge.applicable) {
    lines.push(
      `TPM Safety     : Est. request ${breakdown.tpmGauge.estimatedRequest.toLocaleString()} / ${breakdown.tpmGauge.limit.toLocaleString()} TPM (${breakdown.tpmGauge.status})${breakdown.lowTpmMode ? ` · lowTpmMode ON (-${breakdown.savedByLowTpmTokens} tok)` : ""}`,
    )
  }

  lines.push(
    "",
    "Context Breakdown:",
    `  System prompt : ${bar(c.system)} ${pct(c.system)}  ${c.system} tok`,
    `  Tools (${String(breakdown.activeToolCount).padStart(2)})    : ${bar(c.tools)} ${pct(c.tools)}  ${c.tools} tok`,
    `  Map + Pins    : ${bar(c.mapAndPins)} ${pct(c.mapAndPins)}  ${c.mapAndPins} tok`,
    `  Memory        : ${bar(c.memory)} ${pct(c.memory)}  ${c.memory} tok`,
    `  MCP index     : ${bar(c.mcp)} ${pct(c.mcp)}  ${c.mcp} tok`,
    `  History       : ${bar(c.history)} ${pct(c.history)}  ${c.history} tok`,
    `  Attachments   : ${bar(c.attachments)} ${pct(c.attachments)}  ${c.attachments} tok`,
  )

  if (breakdown.heaviestItem) {
    lines.push(`  Heaviest item : ${breakdown.heaviestItem.label} (${breakdown.heaviestItem.tokens} tok)`)
  }

  const costDisplay =
    summary.totalCostUsd === null
      ? "n/a"
      : summary.totalCostUsd === 0 && !summary.hasUnknownPricing
        ? "FREE"
        : `~$${summary.totalCostUsd.toFixed(4)}${summary.hasUnknownPricing ? " (+n/a)" : ""}`

  lines.push(
    "",
    `Session Usage (${summary.turns} turn(s)):`,
    `  Tokens        : in=${summary.totalInputTokens.toLocaleString()} · out=${summary.totalOutputTokens.toLocaleString()} · cached=${summary.totalCachedTokens.toLocaleString()}`,
    `  Cost & Cache  : ${costDisplay} · Cache Hit=${summary.cacheHitRatePercent}% · Saved=~$${summary.savedByCacheUsd.toFixed(4)}`,
    `  Speed         : Avg TTFT=${summary.avgTtftMs}ms · Avg Speed=${summary.avgTokPerSec} tok/s`,
  )

  if (summary.budgetUsd !== null) {
    lines.push(
      `  Budget Guard  : $${summary.budgetUsd.toFixed(2)} ${summary.budgetExceeded ? "[EXCEEDED!]" : "[OK]"}`,
    )
  }

  if (summary.byModel.length > 0) {
    lines.push("  By Model:")
    for (const m of summary.byModel) {
      lines.push(`    - ${m.modelId}: ${m.turns} turn(s), in=${m.inputTokens}, out=${m.outputTokens}, cost=${m.costLabel}`)
    }
  }

  return lines.join("\n")
}
