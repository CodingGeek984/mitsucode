import fs from "node:fs"
import path from "node:path"
import { scanContent } from "./scanner.js"

export const MAX_MEMORY_TOKENS = 300
export const MAX_MEMORY_CHARS = MAX_MEMORY_TOKENS * 4 // ~1200 chars
export const LOW_TPM_MEMORY_TOKENS = 150
export const LOW_TPM_MEMORY_CHARS = LOW_TPM_MEMORY_TOKENS * 4 // ~600 chars

export interface MemoryRule {
  readonly id: number
  readonly date: string
  readonly text: string
}

export interface MemoryState {
  readonly autoCapture: boolean
  readonly rules: readonly MemoryRule[]
  readonly estimatedTokens: number
  readonly filePath: string
}

export interface MemoryCommandResult {
  readonly ok: boolean
  readonly variant: "info" | "success" | "warning"
  readonly title: string
  readonly message: string
  readonly state: MemoryState
}

const RULE_LINE_RE = /^-\s+\[#(\d+)\s+(\d{4}-\d{2}-\d{2})\]\s+(.+)$/
const AUTO_HEADER_RE = /^<!--\s*mitsu-memory:\s*auto=(on|off)\s*-->$/i

const AUTO_CAPTURE_PATTERNS: readonly RegExp[] = [
  /(?:^|[.!?\n]\s*)(?:всегда\s+(?:используй|пиши|делай|добавляй|применяй|запускай)|никогда\s+не\s+(?:трогай|используй|меняй|удаляй|пушь|коммить)|в\s+этом\s+проекте\s+[^.!?\n]{4,}|запомни(?:,\s*что)?\s+[^.!?\n]{4,})[^.!?\n]*/i,
  /(?:^|[.!?\n]\s*)(?:always\s+(?:use|write|prefer|run|keep)|never\s+(?:modify|touch|use|delete|push|commit)|in\s+this\s+project\s+[^.!?\n]{4,}|remember\s+that\s+[^.!?\n]{4,})[^.!?\n]*/i,
]

export function resolveMemoryFilePath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsu", "memory.md")
}

export function estimateMemoryTokens(rules: readonly MemoryRule[]): number {
  if (rules.length === 0) return 0
  const rendered = rules.map((r) => `- ${r.text}`).join("\n")
  return Math.ceil(rendered.length / 4)
}

export function loadProjectMemory(workspaceRoot: string): MemoryState {
  const filePath = resolveMemoryFilePath(workspaceRoot)
  let autoCapture = true
  const rules: MemoryRule[] = []

  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8")
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim()
        const autoMatch = AUTO_HEADER_RE.exec(trimmed)
        if (autoMatch) {
          autoCapture = autoMatch[1]!.toLowerCase() !== "off"
          continue
        }
        const m = RULE_LINE_RE.exec(trimmed)
        if (m) {
          rules.push({
            id: Number(m[1]),
            date: m[2]!,
            text: m[3]!.trim(),
          })
        }
      }
    }
  } catch {
    // ignore unreadable memory file
  }

  return {
    autoCapture,
    rules,
    estimatedTokens: estimateMemoryTokens(rules),
    filePath,
  }
}

function writeProjectMemory(workspaceRoot: string, autoCapture: boolean, rules: readonly MemoryRule[]): MemoryState {
  const filePath = resolveMemoryFilePath(workspaceRoot)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const lines = [
    "# MitsuCode Project Memory",
    `<!-- mitsu-memory: auto=${autoCapture ? "on" : "off"} -->`,
    "",
    ...rules.map((r) => `- [#${r.id} ${r.date}] ${r.text}`),
    "",
  ]
  fs.writeFileSync(filePath, lines.join("\n"), "utf8")
  return {
    autoCapture,
    rules: [...rules],
    estimatedTokens: estimateMemoryTokens(rules),
    filePath,
  }
}

function pruneRulesToBudget(rules: readonly MemoryRule[], maxChars = MAX_MEMORY_CHARS): MemoryRule[] {
  // Keep newest rules first while deduplicating normalized text
  const seen = new Set<string>()
  const keptReversed: MemoryRule[] = []
  let chars = 0
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i]!
    const norm = rule.text.toLowerCase().replace(/\s+/g, " ").trim()
    if (!norm || seen.has(norm)) continue
    const cost = rule.text.length + 3
    if (chars + cost > maxChars) continue
    seen.add(norm)
    keptReversed.push(rule)
    chars += cost
  }
  return keptReversed.reverse()
}

export function containsSecretInMemory(text: string): boolean {
  const findings = scanContent("memory.md", text)
  return findings.some(
    (f) => f.severity === "CRITICAL" || /secret|key|token|password|credential/i.test(`${f.ruleId} ${f.title}`),
  )
}

export function addMemoryRule(
  workspaceRoot: string,
  rawText: string,
): { readonly ok: boolean; readonly added?: MemoryRule; readonly reason?: string; readonly state: MemoryState } {
  const state = loadProjectMemory(workspaceRoot)
  const clean = rawText.replace(/\s+/g, " ").trim().slice(0, 220)
  if (clean.length < 4) {
    return { ok: false, reason: "Rule text is too short (minimum 4 characters).", state }
  }
  if (containsSecretInMemory(clean)) {
    return {
      ok: false,
      reason: "Blocked: potential API key, token, or secret detected. Never store secrets in .mitsu/memory.md.",
      state,
    }
  }
  const norm = clean.toLowerCase()
  if (state.rules.some((r) => r.text.toLowerCase() === norm)) {
    return { ok: false, reason: "Duplicate rule already exists in project memory.", state }
  }

  const nextId = state.rules.reduce((max, r) => Math.max(max, r.id), 0) + 1
  const date = new Date().toISOString().slice(0, 10)
  const added: MemoryRule = { id: nextId, date, text: clean }
  const pruned = pruneRulesToBudget([...state.rules, added], MAX_MEMORY_CHARS)
  const nextState = writeProjectMemory(workspaceRoot, state.autoCapture, pruned)
  return { ok: true, added, state: nextState }
}

export function removeMemoryRule(workspaceRoot: string, id: number): { readonly removed: boolean; readonly state: MemoryState } {
  const state = loadProjectMemory(workspaceRoot)
  const filtered = state.rules.filter((r) => r.id !== id)
  if (filtered.length === state.rules.length) return { removed: false, state }
  const nextState = writeProjectMemory(workspaceRoot, state.autoCapture, filtered)
  return { removed: true, state: nextState }
}

export function setMemoryAutoCapture(workspaceRoot: string, enabled: boolean): MemoryState {
  const state = loadProjectMemory(workspaceRoot)
  return writeProjectMemory(workspaceRoot, enabled, state.rules)
}

export function clearProjectMemory(workspaceRoot: string): MemoryState {
  const state = loadProjectMemory(workspaceRoot)
  return writeProjectMemory(workspaceRoot, state.autoCapture, [])
}

export function pruneProjectMemory(workspaceRoot: string): MemoryState {
  const state = loadProjectMemory(workspaceRoot)
  const pruned = pruneRulesToBudget(state.rules, MAX_MEMORY_CHARS)
  return writeProjectMemory(workspaceRoot, state.autoCapture, pruned)
}

/**
 * 0-LLM-call heuristic detector for explicit user preferences / project rules in Russian & English.
 */
export function detectPreferenceRule(userText: string): string | null {
  const text = userText.trim()
  if (!text || text.startsWith("/")) return null
  for (const pattern of AUTO_CAPTURE_PATTERNS) {
    const m = pattern.exec(text)
    if (m?.[0]) {
      const candidate = m[0].replace(/^[.!?\s]+/, "").replace(/\s+/g, " ").trim()
      if (candidate.length >= 10 && candidate.length <= 200) {
        return candidate
      }
    }
  }
  return null
}

export function maybeAutoCaptureMemory(
  workspaceRoot: string,
  userText: string,
): { readonly captured: boolean; readonly rule?: MemoryRule } {
  const state = loadProjectMemory(workspaceRoot)
  if (!state.autoCapture) return { captured: false }
  const detected = detectPreferenceRule(userText)
  if (!detected) return { captured: false }
  const res = addMemoryRule(workspaceRoot, detected)
  if (!res.ok || !res.added) return { captured: false }
  return { captured: true, rule: res.added }
}

/**
 * Builds the compact <project_memory> system prompt block ONLY when rules exist.
 * Strictly capped at <= 300 tokens normally and <= 150 tokens in lowTpmMode.
 */
export function buildProjectMemoryBlock(workspaceRoot: string, options?: { readonly lowTpmMode?: boolean }): string | null {
  const state = loadProjectMemory(workspaceRoot)
  if (state.rules.length === 0) return null
  const maxChars = options?.lowTpmMode ? LOW_TPM_MEMORY_CHARS : MAX_MEMORY_CHARS
  const bounded = pruneRulesToBudget(state.rules, maxChars - 40)
  if (bounded.length === 0) return null
  const body = bounded.map((r) => `- ${r.text}`).join("\n")
  return `<project_memory>\n${body}\n</project_memory>`
}

export function executeMemoryCommand(workspaceRoot: string, input?: string): MemoryCommandResult {
  const trimmed = (input ?? "").trim()
  const [sub = "show", ...rest] = trimmed.split(/\s+/)
  const cmd = sub.toLowerCase()
  const arg = rest.join(" ").trim()

  if (!trimmed || cmd === "show" || cmd === "list") {
    const state = loadProjectMemory(workspaceRoot)
    const body =
      state.rules.length === 0
        ? "No project memory rules saved yet. Use `/memory add <rule>`."
        : state.rules.map((r) => `#${r.id} (${r.date}) ${r.text}`).join("\n")
    return {
      ok: true,
      variant: "info",
      title: `Project Memory (${state.estimatedTokens} / ${MAX_MEMORY_TOKENS} tokens · auto: ${state.autoCapture ? "ON" : "OFF"})`,
      message: body,
      state,
    }
  }

  if (cmd === "add") {
    const res = addMemoryRule(workspaceRoot, arg)
    return {
      ok: res.ok,
      variant: res.ok ? "success" : "warning",
      title: res.ok ? `Memory +1 (#${res.added!.id})` : "Memory rule not added",
      message: res.ok
        ? `${res.added!.text} (${res.state.estimatedTokens} / ${MAX_MEMORY_TOKENS} tokens)`
        : res.reason ?? "Could not add rule.",
      state: res.state,
    }
  }

  if (cmd === "remove" || cmd === "rm" || cmd === "del") {
    const id = Number(arg.replace(/^#/, ""))
    if (!Number.isInteger(id) || id <= 0) {
      const state = loadProjectMemory(workspaceRoot)
      return { ok: false, variant: "warning", title: "Usage: /memory remove <id>", message: "Provide a numeric rule ID.", state }
    }
    const res = removeMemoryRule(workspaceRoot, id)
    return {
      ok: res.removed,
      variant: res.removed ? "success" : "warning",
      title: res.removed ? `Removed rule #${id}` : `Rule #${id} not found`,
      message: `${res.state.rules.length} rule(s) remaining (${res.state.estimatedTokens} / ${MAX_MEMORY_TOKENS} tokens).`,
      state: res.state,
    }
  }

  if (cmd === "auto") {
    const mode = arg.toLowerCase()
    if (mode !== "on" && mode !== "off") {
      const state = loadProjectMemory(workspaceRoot)
      return { ok: false, variant: "warning", title: "Usage: /memory auto on|off", message: `Current: ${state.autoCapture ? "ON" : "OFF"}`, state }
    }
    const state = setMemoryAutoCapture(workspaceRoot, mode === "on")
    return {
      ok: true,
      variant: "success",
      title: `Memory auto-capture: ${state.autoCapture ? "ON" : "OFF"}`,
      message: state.autoCapture
        ? "Explicit user preferences will be captured automatically."
        : "Automatic preference capture disabled.",
      state,
    }
  }

  if (cmd === "prune") {
    const state = pruneProjectMemory(workspaceRoot)
    return {
      ok: true,
      variant: "success",
      title: "Project memory pruned",
      message: `${state.rules.length} rule(s) kept (${state.estimatedTokens} / ${MAX_MEMORY_TOKENS} tokens).`,
      state,
    }
  }

  if (cmd === "clear") {
    const state = clearProjectMemory(workspaceRoot)
    return {
      ok: true,
      variant: "warning",
      title: "Project memory cleared",
      message: "Removed all rules from .mitsu/memory.md.",
      state,
    }
  }

  const state = loadProjectMemory(workspaceRoot)
  return {
    ok: false,
    variant: "warning",
    title: "Usage: /memory",
    message: "Expected: /memory show | add <rule> | remove <id> | auto on|off | prune | clear",
    state,
  }
}
