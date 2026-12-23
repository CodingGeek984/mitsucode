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
 * Minimal essential dev tools used when compact payload mode is active
 * for low-TPM providers (e.g. Groq on_demand 7000 TPM).
 */
export const COMPACT_CORE_DEV_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "multi_edit",
  "write",
  "patch",
  "glob",
  "grep",
  "shell",
  "question",
  "todowrite",
])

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
    if (m.includes("qwen")) return 4_500
    // Other Groq on-demand models (llama / gpt-oss) have 6000-12000 TPM caps on free tier
    return 5_200
  }
  return undefined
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

const OPTIONAL_AUTO_CONTEXT_MARKERS = [
  "# Workspace Symbol Map (/map",
  "# Project Context (MITSU.md)",
  "## Namespaces\n\nA namespace is not a tool.",
  "Code Mode catalog",
]

function stripOptionalAutoContext(text: string): string {
  // Remove embedded symbol-map or verbose auto-context sections if concatenated inside a system part
  let result = text
  const symbolMapIdx = result.indexOf("# Workspace Symbol Map (/map")
  if (symbolMapIdx !== -1) {
    const before = result.slice(0, symbolMapIdx).trimEnd()
    // Symbol map is a top-level section; drop until next top-level heading or end
    const rest = result.slice(symbolMapIdx + 28)
    const nextHeading = rest.search(/\n# [A-Z]/)
    const after = nextHeading === -1 ? "" : rest.slice(nextHeading)
    result = [before, after].filter(Boolean).join("\n\n").trim()
  }
  return result
}

function isPureOptionalContextPart(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  return OPTIONAL_AUTO_CONTEXT_MARKERS.some((marker) => trimmed.startsWith(marker))
}

/**
 * Applies adaptive compact payload mode to system parts and tool definitions
 * so requests reliably fit within tight provider TPM caps (e.g. Groq 7000 TPM).
 */
export function applyCompactPayload(input: {
  readonly system: ReadonlyArray<SystemPart>
  readonly messages?: ReadonlyArray<LLMRequest["messages"][number]>
  readonly tools: ReadonlyArray<ToolDefinition>
  readonly agentID?: string
  readonly targetTokens?: number
}): {
  readonly system: Array<SystemPart>
  readonly tools: Array<ToolDefinition>
  readonly estimatedTokens: number
  readonly compacted: boolean
} {
  const targetTokens = input.targetTokens ?? 4_800

  // Step 1: Drop optional auto-context parts (e.g. /map symbol map, verbose MITSU.md, codemode catalog)
  let system: SystemPart[] = input.system
    .filter((part) => !isPureOptionalContextPart(part.text))
    .map((part) => {
      const stripped = stripOptionalAutoContext(part.text)
      return stripped === part.text ? part : { ...part, text: stripped }
    })
    .filter((part) => part.text.trim().length > 0)

  // Step 2: Compact tool descriptions and parameter schemas
  let tools: ToolDefinition[] = input.tools.map((tool) => compactToolDefinition(tool, 120, 56))

  let estimatedTokens = estimatePayloadTokens({ system, messages: input.messages, tools })
  if (estimatedTokens <= targetTokens) {
    return { system, tools, estimatedTokens, compacted: true }
  }

  // Step 3: If still above target in Vibe-Build, narrow to essential core dev tools with ultra-compact descriptions
  if (isVibeBuildAgent(input.agentID)) {
    tools = tools
      .filter((tool) => COMPACT_CORE_DEV_TOOLS.has(tool.name))
      .map((tool) => compactToolDefinition(tool, 72, 36))
    estimatedTokens = estimatePayloadTokens({ system, messages: input.messages, tools })
    if (estimatedTokens <= targetTokens) {
      return { system, tools, estimatedTokens, compacted: true }
    }
  }

  // Step 4: Trim overly long non-primary system parts while preserving core identity + language policy
  const maxSystemChars = Math.max(2_400, targetTokens * 2)
  let systemChars = 0
  const trimmedSystem: SystemPart[] = []
  for (const part of system) {
    const isPolicy =
      part.text.includes("[LANGUAGE_POLICY]") || part.text.includes("[DIRECT_EXECUTION_DIRECTIVE]")
    if (isPolicy) {
      trimmedSystem.push(part)
      systemChars += part.text.length
      continue
    }
    const remaining = maxSystemChars - systemChars
    if (remaining <= 0) continue
    if (part.text.length <= remaining) {
      trimmedSystem.push(part)
      systemChars += part.text.length
    } else {
      trimmedSystem.push({ ...part, text: `${part.text.slice(0, Math.max(200, remaining - 32)).trimEnd()}\n[...trimmed for TPM limit]` })
      systemChars = maxSystemChars
    }
  }
  system = trimmedSystem
  estimatedTokens = estimatePayloadTokens({ system, messages: input.messages, tools })

  return { system, tools, estimatedTokens, compacted: true }
}
