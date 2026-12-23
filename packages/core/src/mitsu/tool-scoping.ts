import type { LLMRequest, SystemPart, ToolDefinition } from "@mitsucode/ai/effect"

/**
 * Agent IDs that operate in security / AppSec / offensive-verification modes
 * and therefore receive security/pentest tool schemas.
 */
export const SECURITY_AGENT_IDS: ReadonlySet<string> = new Set([
  "plan", // Sec-Audit
  "sec-audit",
  "exploit-dev",
  "exploiter",
  "opsec",
  "critic",
])

/**
 * Core development tools always kept in Vibe-Build mode.
 */
export const VIBE_BUILD_CORE_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "multi_edit",
  "write",
  "patch",
  "glob",
  "grep",
  "shell",
  "subagent",
  "question",
  "todowrite",
  "webfetch",
  "websearch",
  "skill",
  "wait",
  "cancel",
  "execute",
])

/**
 * Minimal essential dev tools used when lowTpmMode / compact payload mode is active
 * for low-TPM providers (e.g. Groq on_demand 7000 TPM).
 */
export const COMPACT_CORE_DEV_TOOLS: ReadonlySet<string> = new Set([
  "bash",
  "shell",
  "read",
  "edit",
  "write",
  "glob",
  "grep",
])

export type CompactPayloadLevel = "none" | "compact" | "ultra"

const LOW_TPM_MAX_SYSTEM_CHARS = 2_400 // <= 600 tokens
const ULTRA_COMPACT_MAX_SYSTEM_CHARS = 1_100 // <= 275 tokens

const LOW_TPM_BASE_SYSTEM = [
  "You are MitsuCode, a local terminal AI agent for rapid software development and code security auditing.",
  "Never call yourself OpenCode. Respond directly, concisely, and accurately in the user's language.",
  "Use the provided tools for file reads/edits, searches, and shell commands; keep diffs surgical and secure-by-default.",
].join("\n")

const ULTRA_COMPACT_BASE_SYSTEM =
  "You are MitsuCode, a concise local terminal AI coding agent. Reply directly in the user's language."

/**
 * Explicit security / pentest / AppSec tool names that must NOT be mixed into
 * standard Vibe-Build development requests unless explicitly invoked.
 */
export const SECURITY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "load_knowledge",
  "nmap_parse",
  "nuclei_parse",
  "ffuf_parse",
  "sqlmap_parse",
  "attack_path_suggest",
  "risk_graph_suggest",
  "request_secret",
])

const SECURITY_TOOL_PATTERN =
  /^(?:nmap|nuclei|ffuf|sqlmap|subfinder|httpx|sherlock|osint|pentest|exploit|attack_path|risk_graph|sec_audit|vuln_|cve_)|(?:_parse|_recon|_pentest|_exploit|_audit)$/i

const EXPLICIT_SECURITY_INVOCATION =
  /(?:^|\s)\/(?:pentest|osint|audit|audit-report|scope|jwt|tools|engagement|sandbox|exploit-dev|exploiter|opsec)\b|\b(?:nmap_parse|nuclei_parse|ffuf_parse|sqlmap_parse|attack_path_suggest|risk_graph_suggest|load_knowledge)\b/i

/**
 * Non-core secondary tools hidden by default in Vibe-Build to keep the
 * first-turn request well under 5,000-5,500 tokens.
 */
export const VIBE_BUILD_HIDDEN_NON_CORE_TOOLS: ReadonlySet<string> = new Set([
  "load_knowledge",
  "request_secret",
  "generate_image",
  "generate_video",
  "classify",
  "automation",
  "machine",
  "cross_session",
  "session_interrupt",
  "session_search",
  "artifact_create",
  "artifact_read",
  "artifact_update",
  "artifact_delete",
  "list_mcp_events",
  "list_mcp_resources",
  "read_mcp_resource",
  "opencode",
])

export function isSecurityAgent(agentID?: string): boolean {
  if (!agentID) return false
  return SECURITY_AGENT_IDS.has(agentID.trim().toLowerCase())
}

export function isVibeBuildAgent(agentID?: string): boolean {
  if (!agentID) return true
  const norm = agentID.trim().toLowerCase()
  return norm === "build" || norm === "vibe-build"
}

export function isSecurityToolName(toolName: string): boolean {
  const norm = toolName.trim().toLowerCase()
  return SECURITY_TOOL_NAMES.has(norm) || SECURITY_TOOL_PATTERN.test(norm)
}

export function hasExplicitSecurityInvocation(text?: string): boolean {
  if (!text) return false
  return EXPLICIT_SECURITY_INVOCATION.test(text)
}

/**
 * Returns whether security/pentest tools should be exposed for the given agent and prompt text.
 */
export function shouldExposeSecurityTools(agentID?: string, recentUserText?: string): boolean {
  if (isSecurityAgent(agentID)) return true
  if (hasExplicitSecurityInvocation(recentUserText)) return true
  return false
}

/**
 * Returns tool names that should be hidden for the given agent mode.
 */
export function getModeHiddenTools(agentID?: string, recentUserText?: string): ReadonlySet<string> {
  if (!isVibeBuildAgent(agentID)) return new Set()
  if (shouldExposeSecurityTools(agentID, recentUserText)) {
    // Still hide non-security heavy utility tools when only security tools are requested
    const hidden = new Set(VIBE_BUILD_HIDDEN_NON_CORE_TOOLS)
    hidden.delete("load_knowledge")
    hidden.delete("request_secret")
    return hidden
  }
  return VIBE_BUILD_HIDDEN_NON_CORE_TOOLS
}

/**
 * Filters a list of tool definitions according to the active agent mode.
 * Strips security/pentest schemas (e.g. nmap_parse, nuclei_parse, ffuf_parse, sqlmap_parse,
 * attack_path_suggest, load_knowledge) in Vibe-Build unless explicitly requested.
 */
export function filterToolsForMode<T extends { readonly name: string }>(
  tools: ReadonlyArray<T>,
  options?: { readonly agentID?: string; readonly recentUserText?: string },
): T[] {
  if (!isVibeBuildAgent(options?.agentID)) return [...tools]
  const exposeSecurity = shouldExposeSecurityTools(options?.agentID, options?.recentUserText)
  const hidden = getModeHiddenTools(options?.agentID, options?.recentUserText)
  return tools.filter((tool) => {
    if (!exposeSecurity && isSecurityToolName(tool.name)) return false
    if (hidden.has(tool.name)) return false
    return true
  })
}

/**
 * Known tight-TPM input token budgets for providers/models with strict on-demand TPM limits.
 * Returns a conservative target input token budget (leaving headroom for tokenizer variance
 * and response tokens), or undefined if the provider has ample TPM headroom.
 */
export function getTightTpmInputBudget(providerID: string, modelID: string): number | undefined {
  const p = providerID.trim().toLowerCase()
  const m = modelID.trim().toLowerCase()
  if (p === "groq") {
    // Groq on-demand qwen models have a tight 6000-7000 TPM cap
    if (m.includes("qwen")) return 3_800
    // Other Groq on-demand models (llama / gpt-oss) have 6000-12000 TPM caps on free tier
    return 4_400
  }
  return undefined
}

export function isLowTpmProvider(providerID: string, modelID: string): boolean {
  return getTightTpmInputBudget(providerID, modelID) !== undefined
}

/**
 * Fast, deterministic token estimate (~4 chars per token) across system parts,
 * messages, and serialized tool definitions.
 */
export function estimatePayloadTokens(input: {
  readonly system: ReadonlyArray<SystemPart>
  readonly messages?: ReadonlyArray<LLMRequest["messages"][number]>
  readonly tools: ReadonlyArray<ToolDefinition>
}): number {
  let chars = 0
  for (const part of input.system) {
    chars += part.text.length
  }
  if (input.messages) {
    for (const msg of input.messages) {
      for (const part of msg.content) {
        if (part.type === "text") chars += part.text.length
        else if (part.type === "reasoning") chars += part.text.length
        else if (part.type === "tool-call") chars += part.name.length + JSON.stringify(part.input ?? {}).length
        else if (part.type === "tool-result") chars += JSON.stringify(part.result ?? "").length
      }
    }
  }
  for (const tool of input.tools) {
    chars += tool.name.length + (tool.description?.length ?? 0) + JSON.stringify(tool.inputSchema ?? {}).length + 24
  }
  return Math.ceil(chars / 4)
}

function compactText(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, " ").trim()
  if (singleLine.length <= maxChars) return singleLine
  const firstSentence = /^[^.!?\n]{12,}[.!?]/.exec(singleLine)?.[0]
  if (firstSentence && firstSentence.length <= maxChars) return firstSentence
  return `${singleLine.slice(0, Math.max(16, maxChars - 1)).trimEnd()}…`
}

function compactJsonSchema(schema: unknown, maxDescChars = 64): unknown {
  if (!schema || typeof schema !== "object") return schema
  if (Array.isArray(schema)) return schema.map((item) => compactJsonSchema(item, maxDescChars))
  const obj = schema as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (key === "description" && typeof value === "string") {
      out[key] = compactText(value, maxDescChars)
    } else if (key === "examples" || key === "$comment") {
      continue
    } else {
      out[key] = compactJsonSchema(value, maxDescChars)
    }
  }
  return out
}

export function compactToolDefinition(tool: ToolDefinition, descLimit = 120, paramDescLimit = 64): ToolDefinition {
  return {
    ...tool,
    description: tool.description ? compactText(tool.description, descLimit) : tool.description,
    inputSchema: compactJsonSchema(tool.inputSchema, paramDescLimit) as ToolDefinition["inputSchema"],
  }
}

/**
 * Applies adaptive compact payload mode (`compact` or `ultra`) to system parts and tool definitions
 * so requests physically cannot exceed tight provider TPM caps (e.g. Groq 7000 TPM).
 *
 * - `compact` (lowTpmMode): compact system prompt <= 600 tokens, minimal core dev tools
 *   (bash/shell, read, edit, write, glob, grep) with 1-line tool & parameter descriptions.
 * - `ultra`: minimal system prompt <= 275 tokens and no heavy tool schemas (`tools: []`),
 *   used as a 1-shot retry if a provider still rejects with TPM/413.
 */
export function applyCompactPayload(input: {
  readonly system: ReadonlyArray<SystemPart>
  readonly messages?: ReadonlyArray<LLMRequest["messages"][number]>
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly agentID?: string
  readonly targetTokens?: number
  readonly level?: Exclude<CompactPayloadLevel, "none">
}): {
  readonly system: Array<SystemPart>
  readonly tools: Array<ToolDefinition>
  readonly estimatedTokens: number
  readonly compacted: boolean
  readonly level: Exclude<CompactPayloadLevel, "none">
} {
  const level = input.level ?? "compact"
  const targetTokens = input.targetTokens ?? (level === "ultra" ? 1_500 : 4_200)

  const languagePolicy = input.system.find((part) => part.text.includes("[LANGUAGE_POLICY]"))
  const modeHint = isSecurityAgent(input.agentID)
    ? `Active mode: ${input.agentID} (AppSec / read-only unless explicitly authorized).`
    : "Active mode: Vibe-Build."

  if (level === "ultra") {
    const ultraParts: SystemPart[] = [{ type: "text", text: `${ULTRA_COMPACT_BASE_SYSTEM}\n${modeHint}` }]
    if (languagePolicy) {
      ultraParts.push({
        ...languagePolicy,
        text: compactText(languagePolicy.text, 280),
      })
    }
    const bounded = boundSystemParts(ultraParts, ULTRA_COMPACT_MAX_SYSTEM_CHARS)
    const estimatedTokens = estimatePayloadTokens({ system: bounded, messages: input.messages, tools: [] })
    return { system: bounded, tools: [], estimatedTokens, compacted: true, level }
  }

  // `compact` (lowTpmMode): strict <= 600 token system prompt (drops AGENTS.md, /map, MITSU.md, codemode catalog)
  const compactSystemParts: SystemPart[] = [{ type: "text", text: `${LOW_TPM_BASE_SYSTEM}\n${modeHint}` }]
  if (languagePolicy) {
    compactSystemParts.push(languagePolicy)
  }
  const system = boundSystemParts(compactSystemParts, LOW_TPM_MAX_SYSTEM_CHARS)

  // Narrow tools to minimal core dev subset in Vibe-Build and shorten every description to 1 short line
  const filteredTools = isVibeBuildAgent(input.agentID)
    ? input.tools.filter((tool) => COMPACT_CORE_DEV_TOOLS.has(tool.name))
    : input.tools.slice(0, 8)
  let tools: ToolDefinition[] = filteredTools.map((tool) => compactToolDefinition(tool, 72, 36))

  let estimatedTokens = estimatePayloadTokens({ system, messages: input.messages, tools })
  if (estimatedTokens > targetTokens) {
    tools = filteredTools.map((tool) => compactToolDefinition(tool, 48, 24))
    estimatedTokens = estimatePayloadTokens({ system, messages: input.messages, tools })
  }

  return { system, tools, estimatedTokens, compacted: true, level }
}

function boundSystemParts(parts: ReadonlyArray<SystemPart>, maxChars: number): Array<SystemPart> {
  const out: SystemPart[] = []
  let used = 0
  for (const part of parts) {
    const remaining = maxChars - used
    if (remaining <= 0) break
    if (part.text.length <= remaining) {
      out.push(part)
      used += part.text.length
    } else {
      out.push({ ...part, text: compactText(part.text, remaining) })
      used = maxChars
    }
  }
  return out
}
