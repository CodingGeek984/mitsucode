import { describe, expect, test } from "bun:test"
import {
  checkContextWarning,
  computeContextStats,
  DEFAULT_FALLBACK_CONTEXT_LIMIT,
  formatContextBar,
  formatContextReport,
  getContextZone,
  resetContextWarnings,
} from "../../src/mitsu/context-radar.js"

describe("mitsu/context-radar", () => {
  test("prefers real API usage (input + cache tokens) over character fallback", () => {
    const stats = computeContextStats(
      {
        messages: [
          { role: "user", text: "Hello" },
          {
            role: "assistant",
            text: "Hi there",
            usage: {
              inputTokens: 10_000,
              cacheReadTokens: 4_000,
              cacheWriteTokens: 1_000,
              outputTokens: 500,
            },
          },
        ],
      },
      { id: "test-model", name: "Test Model", contextLimit: 100_000 },
    )

    expect(stats.isEstimatedTokens).toBe(false)
    expect(stats.isEstimatedLimit).toBe(false)
    expect(stats.totalTokens).toBe(15_500)
    expect(stats.percent).toBe(16)
    expect(stats.zone).toBe("NORMAL")
    expect(stats.bar).toBe("[██░░░░░░░░]")
  })

  test("falls back to char/3.8 estimation when usage is absent", () => {
    const stats = computeContextStats(
      {
        systemPromptChars: 380,
        messages: [
          { role: "user", text: "a".repeat(380) },
          {
            role: "assistant",
            text: "b".repeat(380),
            tools: [{ name: "read", inputText: "c".repeat(380), outputText: "d".repeat(3800) }],
          },
        ],
      },
      { contextLimit: 10_000 },
    )

    expect(stats.isEstimatedTokens).toBe(true)
    expect(stats.totalTokens).toBe(100 + 100 + 100 + 1100)
    expect(stats.percent).toBe(14)
    expect(stats.topHeavy[0]?.label).toBe("tool:read")
    expect(stats.breakdown.tools.tokens).toBeGreaterThan(stats.breakdown.user.tokens)
  })

  test("uses safe 128000 fallback when model context limit is missing and never returns NaN/Infinity", () => {
    const stats = computeContextStats({
      messages: [{ role: "user", text: "Check safety" }],
    })
    expect(stats.contextLimit).toBe(DEFAULT_FALLBACK_CONTEXT_LIMIT)
    expect(stats.isEstimatedLimit).toBe(true)
    expect(Number.isFinite(stats.percent)).toBe(true)
    expect(Number.isNaN(stats.percent)).toBe(false)

    const report = formatContextReport(stats, "Unknown Model")
    expect(report).toContain("128,000 (est.)")
  })

  test("classifies NORMAL (0-59%), WARN (60-79%), and CRITICAL (80%+) zones accurately", () => {
    expect(getContextZone(0)).toBe("NORMAL")
    expect(getContextZone(59)).toBe("NORMAL")
    expect(getContextZone(60)).toBe("WARN")
    expect(getContextZone(79)).toBe("WARN")
    expect(getContextZone(80)).toBe("CRITICAL")
    expect(getContextZone(120)).toBe("CRITICAL")
  })

  test("formats context bar cleanly for 0%, 50%, 100%, and 120% (clamped)", () => {
    expect(formatContextBar(0, 10)).toBe("[░░░░░░░░░░]")
    expect(formatContextBar(50, 10)).toBe("[█████░░░░░]")
    expect(formatContextBar(100, 10)).toBe("[██████████]")
    expect(formatContextBar(120, 10)).toBe("[██████████]")
  })

  test("fires 75% and 90% threshold warnings at most once per session", () => {
    resetContextWarnings("sess-1")
    expect(checkContextWarning("sess-1", 50)).toBeUndefined()
    const w75 = checkContextWarning("sess-1", 76)
    expect(w75?.level).toBe("warn")
    expect(w75?.message).toContain("[Context Radar]")
    // Second time at 78% should not spam
    expect(checkContextWarning("sess-1", 78)).toBeUndefined()
    // Crossing 90% fires once
    const w90 = checkContextWarning("sess-1", 92)
    expect(w90?.level).toBe("critical")
    expect(w90?.message).toContain("/ctx compact")
    expect(checkContextWarning("sess-1", 95)).toBeUndefined()
    resetContextWarnings("sess-1")
  })
})
