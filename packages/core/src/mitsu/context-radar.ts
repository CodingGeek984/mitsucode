export type ContextZone = "NORMAL" | "WARN" | "CRITICAL"

export interface ContextCategoryStat {
  readonly tokens: number
  readonly percent: number
}

export interface ContextHeavyItem {
  readonly label: string
  readonly category: "user" | "assistant" | "tools"
  readonly tokens: number
  readonly percent: number
}

export interface ContextRadarMessage {
  readonly role: "system" | "user" | "assistant"
  readonly text?: string
  readonly reasoning?: string
  readonly tools?: ReadonlyArray<{
    readonly name: string
    readonly inputText?: string
    readonly outputText?: string
  }>
  readonly usage?: {
    readonly inputTokens?: number
    readonly promptTokens?: number
    readonly outputTokens?: number
    readonly reasoningTokens?: number
    readonly cacheReadTokens?: number
    readonly cacheWriteTokens?: number
  }
}

export interface ContextRadarSessionInput {
  readonly systemPromptChars?: number
  readonly messages: readonly ContextRadarMessage[]
}

export interface ContextRadarModelMeta {
  readonly id?: string
  readonly name?: string
  readonly contextLimit?: number
}

export interface ContextRadarStats {
  readonly totalTokens: number
  readonly contextLimit: number
  readonly isEstimatedLimit: boolean
  readonly isEstimatedTokens: boolean
  readonly percent: number
  readonly rawPercent: number
  readonly zone: ContextZone
  readonly bar: string
  readonly breakdown: {
    readonly system: ContextCategoryStat
    readonly user: ContextCategoryStat
    readonly assistant: ContextCategoryStat
    readonly tools: ContextCategoryStat
  }
  readonly topHeavy: readonly ContextHeavyItem[]
}

export const DEFAULT_FALLBACK_CONTEXT_LIMIT = 128_000
const CHARS_PER_TOKEN = 3.8
const DEFAULT_SYSTEM_PROMPT_CHARS = 3_800

export function estimateTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

export function getContextZone(percent: number): ContextZone {
  if (!Number.isFinite(percent) || percent < 60) return "NORMAL"
  if (percent < 80) return "WARN"
  return "CRITICAL"
}

export function formatContextBar(percent: number, width = 10): string {
  const safeWidth = Math.max(1, Math.floor(width))
  const clamped = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
  const filled = Math.round((clamped / 100) * safeWidth)
  return `[${"█".repeat(filled)}${"░".repeat(safeWidth - filled)}]`
}

export function computeContextStats(
  session: ContextRadarSessionInput,
  modelMeta?: ContextRadarModelMeta,
): ContextRadarStats {
  const hasValidLimit =
    typeof modelMeta?.contextLimit === "number" &&
    Number.isFinite(modelMeta.contextLimit) &&
    modelMeta.contextLimit > 0
  const contextLimit = hasValidLimit ? Math.floor(modelMeta!.contextLimit!) : DEFAULT_FALLBACK_CONTEXT_LIMIT
  const isEstimatedLimit = !hasValidLimit

  let systemTokens = estimateTokens(session.systemPromptChars ?? DEFAULT_SYSTEM_PROMPT_CHARS)
  let userTokens = 0
  let assistantTokens = 0
  let toolsTokens = 0
  const heavyItems: Array<{ label: string; category: "user" | "assistant" | "tools"; tokens: number }> = []

  let lastUsageTotal: number | undefined

  for (let i = 0; i < session.messages.length; i++) {
    const msg = session.messages[i]!
    if (msg.role === "system") {
      systemTokens += estimateTokens((msg.text ?? "").length)
      continue
    }
    if (msg.role === "user") {
      const tokens = estimateTokens((msg.text ?? "").length)
      userTokens += tokens
      if (tokens > 0) {
        const preview = (msg.text ?? "").replace(/\s+/g, " ").trim().slice(0, 36)
        heavyItems.push({ label: `user: ${preview || `message #${i + 1}`}`, category: "user", tokens })
      }
      continue
    }
    // Assistant message
    const textTokens = estimateTokens((msg.text ?? "").length + (msg.reasoning ?? "").length)
    assistantTokens += textTokens
    if (textTokens > 0) {
      heavyItems.push({ label: `assistant step #${i + 1}`, category: "assistant", tokens: textTokens })
    }
    for (const tool of msg.tools ?? []) {
      const tTokens = estimateTokens((tool.inputText ?? "").length + (tool.outputText ?? "").length)
      toolsTokens += tTokens
      if (tTokens > 0) {
        heavyItems.push({ label: `tool:${tool.name}`, category: "tools", tokens: tTokens })
      }
    }
    if (msg.usage) {
      const input = msg.usage.inputTokens ?? msg.usage.promptTokens ?? 0
      const cacheRead = msg.usage.cacheReadTokens ?? 0
      const cacheWrite = msg.usage.cacheWriteTokens ?? 0
      const output = msg.usage.outputTokens ?? 0
      const reasoning = msg.usage.reasoningTokens ?? 0
      const sum = input + cacheRead + cacheWrite + output + reasoning
      if (Number.isFinite(sum) && sum > 0) {
        lastUsageTotal = Math.round(sum)
      }
    }
  }

  const estimatedSum = systemTokens + userTokens + assistantTokens + toolsTokens
  const isEstimatedTokens = lastUsageTotal === undefined
  const totalTokens = isEstimatedTokens ? (session.messages.length === 0 ? 0 : estimatedSum) : lastUsageTotal!

  const rawPercent = totalTokens > 0 ? (totalTokens / contextLimit) * 100 : 0
  const percent = Number.isFinite(rawPercent) ? Math.max(0, Math.round(rawPercent)) : 0
  const zone = getContextZone(percent)
  const bar = formatContextBar(percent, 10)

  const scale = estimatedSum > 0 && totalTokens > 0 ? totalTokens / estimatedSum : 1
  const scaledSystem = totalTokens === 0 ? 0 : Math.round(systemTokens * scale)
  const scaledUser = totalTokens === 0 ? 0 : Math.round(userTokens * scale)
  const scaledAssistant = totalTokens === 0 ? 0 : Math.round(assistantTokens * scale)
  const scaledTools = totalTokens === 0 ? 0 : Math.max(0, totalTokens - scaledSystem - scaledUser - scaledAssistant)

  const pct = (value: number) => (totalTokens > 0 ? Math.round((value / totalTokens) * 100) : 0)

  const topHeavy: ContextHeavyItem[] = heavyItems
    .map((item) => {
      const scaled = Math.round(item.tokens * scale)
      return {
        label: item.label,
        category: item.category,
        tokens: scaled,
        percent: pct(scaled),
      }
    })
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 3)

  return {
    totalTokens,
    contextLimit,
    isEstimatedLimit,
    isEstimatedTokens,
    percent,
    rawPercent: Number.isFinite(rawPercent) ? rawPercent : 0,
    zone,
    bar,
    breakdown: {
      system: { tokens: scaledSystem, percent: pct(scaledSystem) },
      user: { tokens: scaledUser, percent: pct(scaledUser) },
      assistant: { tokens: scaledAssistant, percent: pct(scaledAssistant) },
      tools: { tokens: scaledTools, percent: pct(scaledTools) },
    },
    topHeavy,
  }
}

export function formatContextReport(stats: ContextRadarStats, modelLabel: string): string {
  const limitLabel = `${stats.contextLimit.toLocaleString("en-US")}${stats.isEstimatedLimit ? " (est.)" : ""}`
  const usageLabel = `${stats.totalTokens.toLocaleString("en-US")}${stats.isEstimatedTokens ? " (est.)" : ""}`
  const messagesTokens = stats.breakdown.user.tokens + stats.breakdown.assistant.tokens
  const messagesPct = stats.breakdown.user.percent + stats.breakdown.assistant.percent
  const lines = [
    `[Context Radar] ${modelLabel} · Limit: ${limitLabel}`,
    `CTX ${stats.percent}% ${stats.bar} (${usageLabel} / ${limitLabel}) [${stats.zone}]`,
    `Breakdown: System ${stats.breakdown.system.tokens} (${stats.breakdown.system.percent}%) · Messages ${messagesTokens} (${messagesPct}%) · Tool outputs ${stats.breakdown.tools.tokens} (${stats.breakdown.tools.percent}%)`,
  ]
  if (stats.topHeavy.length > 0) {
    lines.push(
      `Top heavy: ${stats.topHeavy.map((item, i) => `${i + 1}) ${item.label} (~${item.tokens} tok, ${item.percent}%)`).join(" | ")}`,
    )
  }
  return lines.join("\n")
}

const warned75 = new Set<string>()
const warned90 = new Set<string>()

export function checkContextWarning(
  sessionID: string,
  percent: number,
): { readonly level: "warn" | "critical"; readonly message: string } | undefined {
  if (!sessionID || !Number.isFinite(percent)) return undefined
  if (percent >= 90 && !warned90.has(sessionID)) {
    warned90.add(sessionID)
    warned75.add(sessionID)
    return {
      level: "critical",
      message: "[Context Radar] Context critical (90%+). Consider /ctx compact or starting a new session.",
    }
  }
  if (percent >= 75 && !warned75.has(sessionID)) {
    warned75.add(sessionID)
    return {
      level: "warn",
      message: `[Context Radar] Context at ${percent}% (75%+). Run /ctx to inspect heavy tool outputs or compact history.`,
    }
  }
  return undefined
}

export function resetContextWarnings(sessionID?: string): void {
  if (sessionID) {
    warned75.delete(sessionID)
    warned90.delete(sessionID)
    return
  }
  warned75.clear()
  warned90.clear()
}
