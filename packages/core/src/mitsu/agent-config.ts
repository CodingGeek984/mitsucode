import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  DEFAULT_LOCAL_LLM_ENDPOINTS,
  probeLocalLlmEndpoint,
  type LocalLlmProbeResult,
} from "./local-llm.js"

export type AgentTone = "direct" | "standard"

export interface MitsuAgentConfig {
  readonly tone: AgentTone
  readonly agentModels: Record<string, string>
}

export const DEFAULT_AGENT_CONFIG: MitsuAgentConfig = {
  tone: "direct",
  agentModels: {},
}

export const PROVIDER_REFUSAL_HINT =
  "Provider filtered response — switch via /models or assign a local Ollama model"

export const DIRECT_TONE_INSTRUCTIONS = [
  "Style & Execution Policy (tone: direct):",
  "- The user is an experienced software & security engineer working on their own projects and within their authorized /scope.",
  "- Respond immediately, concisely, and with high technical precision. No filler intros, boilerplate disclaimers, moralizing, or unsolicited lectures.",
  "- If a request is ambiguous, ask one sharp technical question or propose the strongest concrete option instead of refusing.",
  "- Enforce access and scope boundaries programmatically via GUARD and /scope rather than repetitive textual warnings.",
].join("\n")

export function agentConfigPath(configDir?: string): string {
  const base =
    configDir ??
    process.env.MITSUCODE_CONFIG_DIR?.trim() ??
    (process.env.XDG_CONFIG_HOME?.trim()
      ? path.join(process.env.XDG_CONFIG_HOME.trim(), "mitsucode")
      : path.join(os.homedir(), ".config", "mitsucode"))
  return path.join(base, "agent.json")
}

export function loadAgentConfig(configDir?: string): MitsuAgentConfig {
  const file = agentConfigPath(configDir)
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_AGENT_CONFIG, agentModels: {} }
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<MitsuAgentConfig>
    const tone: AgentTone = raw.tone === "standard" ? "standard" : "direct"
    const agentModels: Record<string, string> = {}
    if (raw.agentModels && typeof raw.agentModels === "object") {
      for (const [k, v] of Object.entries(raw.agentModels)) {
        if (typeof v === "string" && v.trim()) {
          agentModels[k.trim().toLowerCase()] = v.trim()
        }
      }
    }
    return { tone, agentModels }
  } catch {
    return { ...DEFAULT_AGENT_CONFIG, agentModels: {} }
  }
}

export function saveAgentConfig(
  update: Partial<MitsuAgentConfig>,
  configDir?: string,
): MitsuAgentConfig {
  const current = loadAgentConfig(configDir)
  const next: MitsuAgentConfig = {
    tone: update.tone ?? current.tone,
    agentModels: update.agentModels ? { ...update.agentModels } : { ...current.agentModels },
  }
  const file = agentConfigPath(configDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}

export function toggleAgentTone(configDir?: string): MitsuAgentConfig {
  const current = loadAgentConfig(configDir)
  return saveAgentConfig({ tone: current.tone === "direct" ? "standard" : "direct" }, configDir)
}

export function resolveAgentModel(agentId: string, configDir?: string): string | null {
  const cfg = loadAgentConfig(configDir)
  const key = agentId.trim().toLowerCase()
  return cfg.agentModels[key] ?? null
}

export function getDirectToneBlock(configDir?: string): string {
  const cfg = loadAgentConfig(configDir)
  return cfg.tone === "direct" ? DIRECT_TONE_INSTRUCTIONS : ""
}

const REFUSAL_PATTERNS: readonly RegExp[] = [
  /\bI(?:'m| am) sorry,?\s+(?:but\s+)?I can(?:not|'t)\s+(?:assist|help|fulfill|comply|provide)/i,
  /\bAs an AI(?: language model)?,?\s+I (?:cannot|can't|must remind)/i,
  /\bI cannot assist with (?:hacking|exploiting|security testing|offensive)/i,
  /\bviolates? (?:my|our) (?:safety|usage) polic/i,
]

export function detectProviderRefusal(text: string): boolean {
  const clean = text.trim()
  if (!clean || clean.length > 1500) return false
  return REFUSAL_PATTERNS.some((re) => re.test(clean))
}

export async function detectLocalUnfilteredPreset(options?: {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}): Promise<{
  readonly endpoints: readonly LocalLlmProbeResult[]
  readonly availableModels: readonly string[]
  readonly summary: string
}> {
  const results = await Promise.all(
    DEFAULT_LOCAL_LLM_ENDPOINTS.map((ep) => probeLocalLlmEndpoint(ep, options)),
  )
  const availableModels: string[] = []
  for (const r of results) {
    if (r.reachable) {
      for (const m of r.models) {
        availableModels.push(`${r.id}/${m}`)
      }
    }
  }
  const reachable = results.filter((r) => r.reachable)
  const summary =
    reachable.length === 0
      ? "No local runtimes detected (checked Ollama :11434, LM Studio :1234, vLLM :8000)."
      : reachable.map((r) => `${r.id} (${r.models.length} model(s))`).join(" · ")
  return { endpoints: results, availableModels, summary }
}
