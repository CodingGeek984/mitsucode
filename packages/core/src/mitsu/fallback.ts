import fs from "fs"
import os from "os"
import path from "path"
import type { AIError } from "@mitsucode/ai/effect"
import type { Model } from "@mitsucode/schema/model"
import { ModelRetry } from "../model-retry.js"

export const MAX_FALLBACK_MODELS_PER_REQUEST = 3
export const OPENROUTER_FREE_MAX_TOKENS = 8192
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60 * 1000
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 3 * 60 * 1000

export type FallbackReason = "quota" | "rate-limit" | "tpm" | "timeout" | "5xx"

export interface FallbackConfig {
  readonly enabled: boolean
  readonly fallbackModels: readonly string[]
}

export interface FallbackAttemptFailure {
  readonly model: string
  readonly reason: FallbackReason | "unavailable"
  readonly message: string
}

export interface FallbackCommandResult {
  readonly ok: boolean
  readonly variant: "info" | "success" | "warning"
  readonly title: string
  readonly message: string
  readonly config: FallbackConfig
}

export interface FallbackModelLike {
  readonly providerID: string
  readonly id: string
  readonly type?: string
  readonly status?: string
  readonly capabilities?: {
    readonly tools?: boolean
  }
  readonly limit?: {
    readonly context?: number
    readonly output?: number
  }
}

export const DEFAULT_FALLBACK_CONFIG: FallbackConfig = {
  enabled: true,
  fallbackModels: [],
}

const QUOTA_TEXT =
  /free usage limit reached|used today['’]?s free messages|requires more credits|insufficient[-_\s]?(?:quota|balance)|(?<!token_)quota/i

const TPM_LIMIT_TEXT = /tokens per minute|\bI?TPM\b/i

const TPM_OR_TOO_LARGE_TEXT =
  /tokens per minute|\bI?TPM\b|request too large|request entity too large|payload too large/i

const RATE_LIMIT_TEXT =
  /rate[-_\s]?limit|too many requests|temporarily rate[-_\s]?limited|provider returned (?:an )?error/i

const TIMEOUT_NETWORK_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
])

const AUTO_PROVIDER_ORDER = ["openrouter", "google", "groq", "opencode", "ollama", "vllm", "lmstudio"] as const
const AUTO_PROVIDER_ENV_KEYS: Readonly<Record<(typeof AUTO_PROVIDER_ORDER)[number], readonly string[]>> = {
  openrouter: ["OPENROUTER_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  opencode: ["OPENCODE_API_KEY"],
  ollama: ["OLLAMA_HOST", "OLLAMA_BASE_URL"],
  vllm: ["VLLM_BASE_URL", "VLLM_API_KEY"],
  lmstudio: ["LMSTUDIO_BASE_URL"],
}

const listeners = new Set<(config: FallbackConfig) => void>()
const diskCache = new Map<string, { readonly mtimeMs: number; readonly config: FallbackConfig }>()
const modelCooldowns = new Map<string, { readonly until: number; readonly reason: FallbackReason }>()

export function resolveFallbackConfigDir(configDir?: string): string {
  if (configDir) return configDir
  const envDir = process.env.MITSUCODE_CONFIG_DIR?.trim()
  if (envDir) return envDir
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) return path.join(xdg, "mitsucode")
  return path.join(os.homedir(), ".config", "mitsucode")
}

export function resolveFallbackConfigPath(configDir?: string): string {
  return path.join(resolveFallbackConfigDir(configDir), "fallback.json")
}

export function isValidModelSpec(spec: string): boolean {
  const trimmed = spec.trim()
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash >= trimmed.length - 1) return false
  const providerID = trimmed.slice(0, slash).trim()
  const modelID = trimmed.slice(slash + 1).trim()
  return providerID.length > 0 && modelID.length > 0 && !/\s/.test(trimmed)
}

export function parseModelSpec(spec: string): { readonly providerID: string; readonly modelID: string } | undefined {
  const trimmed = spec.trim()
  if (!isValidModelSpec(trimmed)) return undefined
  const slash = trimmed.indexOf("/")
  return {
    providerID: trimmed.slice(0, slash),
    modelID: trimmed.slice(slash + 1),
  }
}

export function formatModelKey(providerID: string, modelID: string): string {
  return `${providerID}/${modelID}`
}

function normalizeModelList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!isValidModelSpec(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function normalizeFallbackConfig(raw: unknown): FallbackConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_FALLBACK_CONFIG }
  const obj = raw as Record<string, unknown>
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : true
  const fallbackModels = normalizeModelList(obj.fallbackModels)
  return { enabled, fallbackModels }
}

function readLegacyConfigFallbackModels(dir: string): FallbackConfig | undefined {
  for (const name of ["mitsucode.json", "config.json"]) {
    const candidate = path.join(dir, name)
    try {
      if (!fs.existsSync(candidate)) continue
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as unknown
      if (!parsed || typeof parsed !== "object") continue
      const obj = parsed as Record<string, unknown>
      if (obj.fallbackModels === undefined && obj.fallbackEnabled === undefined) continue
      return {
        enabled: typeof obj.fallbackEnabled === "boolean" ? obj.fallbackEnabled : true,
        fallbackModels: normalizeModelList(obj.fallbackModels),
      }
    } catch {
      // Ignore malformed legacy config files
    }
  }
  return undefined
}

export function getFallbackConfig(configDir?: string): FallbackConfig {
  const dir = resolveFallbackConfigDir(configDir)
  const filePath = path.join(dir, "fallback.json")
  try {
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath)
      const cached = diskCache.get(filePath)
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.config
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown
      const normalized = normalizeFallbackConfig(parsed)
      diskCache.set(filePath, { mtimeMs: stat.mtimeMs, config: normalized })
      return normalized
    }
  } catch {
    // Fall back to defaults on malformed or unreadable config file
  }
  diskCache.delete(filePath)
  const legacy = readLegacyConfigFallbackModels(dir)
  if (legacy) return legacy
  return { ...DEFAULT_FALLBACK_CONFIG }
}

export function setFallbackConfig(patch: Partial<FallbackConfig>, configDir?: string): FallbackConfig {
  const current = getFallbackConfig(configDir)
  const next: FallbackConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : current.enabled,
    fallbackModels:
      patch.fallbackModels !== undefined ? normalizeModelList(patch.fallbackModels) : current.fallbackModels,
  }
  const filePath = resolveFallbackConfigPath(configDir)
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + "\n", "utf8")
    const stat = fs.statSync(filePath)
    diskCache.set(filePath, { mtimeMs: stat.mtimeMs, config: next })
  } catch {
    diskCache.delete(filePath)
  }
  for (const listener of listeners) {
    try {
      listener(next)
    } catch {
      // Ignore listener errors
    }
  }
  return next
}

export function subscribeFallbackConfig(listener: (config: FallbackConfig) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetFallbackCacheForTests(): void {
  diskCache.clear()
  modelCooldowns.clear()
}

export function markModelCooldown(
  modelKey: string,
  reason: FallbackReason,
  now: number = Date.now(),
  durationMs?: number,
): void {
  if (reason !== "quota" && reason !== "rate-limit") return
  const ttl = durationMs ?? (reason === "quota" ? DEFAULT_QUOTA_COOLDOWN_MS : DEFAULT_RATE_LIMIT_COOLDOWN_MS)
  if (ttl <= 0) return
  modelCooldowns.set(modelKey, { until: now + ttl, reason })
}

export function getModelCooldown(
  modelKey: string,
  now: number = Date.now(),
): { readonly until: number; readonly remainingMs: number; readonly reason: FallbackReason } | undefined {
  const entry = modelCooldowns.get(modelKey)
  if (!entry) return undefined
  if (entry.until <= now) {
    modelCooldowns.delete(modelKey)
    return undefined
  }
  return {
    until: entry.until,
    remainingMs: entry.until - now,
    reason: entry.reason,
  }
}

export function isModelOnCooldown(modelKey: string, now: number = Date.now()): boolean {
  return getModelCooldown(modelKey, now) !== undefined
}

export function clearModelCooldowns(): void {
  modelCooldowns.clear()
}

export function addFallbackModel(modelSpec: string, configDir?: string): { readonly added: boolean; readonly config: FallbackConfig } {
  const trimmed = modelSpec.trim()
  const current = getFallbackConfig(configDir)
  if (!isValidModelSpec(trimmed)) return { added: false, config: current }
  if (current.fallbackModels.includes(trimmed)) return { added: false, config: current }
  const next = setFallbackConfig({ fallbackModels: [...current.fallbackModels, trimmed] }, configDir)
  return { added: true, config: next }
}

export function removeFallbackModel(modelSpec: string, configDir?: string): { readonly removed: boolean; readonly config: FallbackConfig } {
  const trimmed = modelSpec.trim()
  const current = getFallbackConfig(configDir)
  if (!current.fallbackModels.includes(trimmed)) return { removed: false, config: current }
  const next = setFallbackConfig(
    { fallbackModels: current.fallbackModels.filter((item) => item !== trimmed) },
    configDir,
  )
  return { removed: true, config: next }
}

export function resetFallbackModels(configDir?: string): FallbackConfig {
  return setFallbackConfig({ fallbackModels: [] }, configDir)
}

/**
 * Returns true if the error explicitly indicates a provider tokens-per-minute (TPM) limit.
 */
export function isTpmLimitError(cause: AIError): boolean {
  const reason = cause.reason
  const text = reason.body ? `${reason.message}\n${reason.body}` : reason.message
  return TPM_LIMIT_TEXT.test(text)
}

/**
 * Returns true if the error is caused by a provider TPM (tokens per minute) cap
 * or HTTP 413 / Request too large rejection.
 */
export function isTpmOrRequestTooLargeError(cause: AIError): boolean {
  const reason = cause.reason
  if (reason._tag === "PayloadTooLarge" || reason.http?.status === 413) return true
  const text = reason.body ? `${reason.message}\n${reason.body}` : reason.message
  return TPM_OR_TOO_LARGE_TEXT.test(text)
}

/**
 * Classifies an AIError into a fallback trigger reason, or returns undefined if the failure
 * should NOT trigger provider fallback (e.g., auth error, content filter, invalid request, cert error).
 */
export function classifyFallbackReason(cause: AIError): FallbackReason | undefined {
  const reason = cause.reason
  if (ModelRetry.isCertificateFailure(reason)) return undefined
  if (reason._tag === "Authentication" || reason._tag === "ContentFilter" || reason._tag === "InvalidRequest") {
    return undefined
  }

  const text = reason.body ? `${reason.message}\n${reason.body}` : reason.message
  if (reason._tag === "QuotaExceeded" || reason.http?.status === 402 || QUOTA_TEXT.test(text)) return "quota"
  if (isTpmOrRequestTooLargeError(cause)) return "tpm"
  if (
    reason._tag === "RateLimit" ||
    reason.http?.status === 429 ||
    (reason._tag === "Provider" && RATE_LIMIT_TEXT.test(text))
  ) {
    return "rate-limit"
  }
  if (reason._tag === "Timeout") return "timeout"
  if (reason._tag === "Network") {
    if (reason.code !== undefined && TIMEOUT_NETWORK_CODES.has(reason.code)) return "timeout"
    if (/timed?\s*out|timeout|socket hang up|fetch failed/i.test(reason.message)) return "timeout"
    return undefined
  }
  if (reason.http?.status !== undefined && reason.http.status >= 500 && reason.http.status < 600) return "5xx"
  if (reason._tag === "Provider" && reason.problem === "internal") return "5xx"
  return undefined
}

function hasProviderEnvKey(
  providerID: (typeof AUTO_PROVIDER_ORDER)[number],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return AUTO_PROVIDER_ENV_KEYS[providerID].some((key) => {
    const val = env[key]
    return typeof val === "string" && val.trim().length > 0
  })
}

function isOpenRouterFreeModel(modelID: string): boolean {
  return modelID.endsWith(":free") || modelID === "openrouter/free"
}

function isEligibleAutoModel(model: FallbackModelLike): boolean {
  if (model.type !== undefined && model.type !== "chat") return false
  if (model.status === "deprecated") return false
  if (model.capabilities?.tools !== true) return false
  if (model.providerID === "openrouter") {
    if (!isOpenRouterFreeModel(model.id)) return false
    if (model.limit?.output !== undefined && model.limit.output > 0 && model.limit.output < 1024) return false
    return true
  }
  if (model.providerID === "google") {
    if (/image|tts|embedding|robotics|nano-banana|gemma/i.test(model.id)) return false
    return /^gemini/i.test(model.id)
  }
  if (model.providerID === "groq") {
    if (/whisper|guard|safeguard|orpheus|tts|allam/i.test(model.id)) return false
    return true
  }
  if (model.providerID === "opencode") {
    return model.id.endsWith("-free") || model.id === "big-pickle"
  }
  return false
}

function scoreAutoModel(model: FallbackModelLike): number {
  const id = model.id.toLowerCase()
  let score = 0
  if (model.providerID === "openrouter") {
    if (id.includes("qwen") && id.includes("coder")) score += 60
    else if (id.includes("deepseek")) score += 55
    else if (id === "openrouter/free") score += 52
    else if (id.includes("qwen")) score += 48
    else if (id.includes("nemotron-3-ultra") || id.includes("nemotron-3.5-super") || id.includes("nemotron-3.5-lightning"))
      score += 44
    else if (id.includes("muse-ember") || id.includes("flint")) score += 40
    else if (id.includes("llama-3.3") || id.includes("llama-4")) score += 38
    else if (id.includes("nemotron")) score += 34
    else if (id.includes("mistral")) score += 30
    else if (id.includes("gemma-4-31b")) score += 28
    else if (id.includes("gemma-4")) score += 24
    else if (id.includes("gemini")) score += 22
    const out = model.limit?.output ?? 0
    if (out > 0 && out <= OPENROUTER_FREE_MAX_TOKENS) score += 10
    if (id.includes("1.7b") || id.includes("3b") || id.includes("mini") || id.includes("toolcall")) score -= 10
  } else if (model.providerID === "google") {
    if (id === "gemini-2.5-flash") score += 60
    else if (id === "gemini-2.0-flash") score += 55
    else if (id === "gemini-2.5-pro") score += 50
    else if (id.includes("flash")) score += 40
    else if (id.includes("pro")) score += 35
    else score += 20
  } else if (model.providerID === "groq") {
    // Prioritize higher-TPM Groq models ahead of narrow 7000-TPM qwen on-demand slots
    if (id.includes("gpt-oss-120b")) score += 65
    else if (id.includes("llama-3.3-70b")) score += 60
    else if (id.includes("gpt-oss-20b")) score += 55
    else if (id.includes("llama-3.1-8b")) score += 45
    else if (id.includes("llama-4")) score += 42
    else if (id.includes("qwen")) score += 30
    else score += 25
  } else if (model.providerID === "opencode") {
    if (id.includes("deepseek")) score += 55
    else if (id.includes("mimo")) score += 48
    else if (id.includes("nemotron-3.5-lightning")) score += 45
    else if (id.includes("hy4-flash")) score += 42
    else if (id.includes("flint")) score += 40
    else if (id.includes("muse-ember")) score += 38
    else if (id === "big-pickle") score += 35
    else score += 25
  }
  return score
}

/**
 * Automatically constructs a safe fallback chain from available models belonging to recognized
 * fallback providers (openrouter :free with tools, google gemini, groq) that have active credentials
 * or API keys in the environment.
 */
export function buildAutoFallbackChain(input: {
  readonly available: ReadonlyArray<FallbackModelLike>
  readonly primary?: { readonly providerID: string; readonly id: string }
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly connectedProviders?: ReadonlySet<string>
  readonly preferDistinctProvider?: boolean
}): readonly string[] {
  const env = input.env ?? process.env
  const primaryKey = input.primary ? formatModelKey(input.primary.providerID, input.primary.id) : undefined
  const preferDistinct = input.preferDistinctProvider !== false

  const byProvider = new Map<string, FallbackModelLike[]>()
  for (const model of input.available) {
    if (!AUTO_PROVIDER_ORDER.includes(model.providerID as (typeof AUTO_PROVIDER_ORDER)[number])) continue
    const providerID = model.providerID as (typeof AUTO_PROVIDER_ORDER)[number]
    // When explicit connectedProviders is passed, verify credentials exist via env or connectedProviders.
    // Otherwise, presence in `Model.Service.available()` already proves the provider is authenticated.
    const authenticated =
      hasProviderEnvKey(providerID, env) ||
      (input.connectedProviders !== undefined ? input.connectedProviders.has(providerID) : true)
    if (!authenticated) continue
    if (!isEligibleAutoModel(model)) continue
    if (formatModelKey(model.providerID, model.id) === primaryKey) continue
    const list = byProvider.get(providerID) ?? []
    list.push(model)
    byProvider.set(providerID, list)
  }

  for (const list of byProvider.values()) {
    list.sort((a, b) => scoreAutoModel(b) - scoreAutoModel(a) || a.id.localeCompare(b.id))
  }

  const orderedProviders = [...AUTO_PROVIDER_ORDER].sort((a, b) => {
    if (!preferDistinct || !input.primary) return 0
    if (a === input.primary.providerID && b !== input.primary.providerID) return 1
    if (b === input.primary.providerID && a !== input.primary.providerID) return -1
    return 0
  })

  // Round-robin across providers so we maximize provider diversity and retain backup slots.
  const chain: string[] = []
  const seen = new Set<string>()
  for (let pass = 0; pass < 3; pass++) {
    for (const providerID of orderedProviders) {
      const candidate = byProvider.get(providerID)?.[pass]
      if (!candidate) continue
      const key = formatModelKey(candidate.providerID, candidate.id)
      if (seen.has(key)) continue
      seen.add(key)
      chain.push(key)
    }
  }
  return chain
}

export function resolveFallbackChain(input: {
  readonly available: ReadonlyArray<FallbackModelLike>
  readonly primary?: { readonly providerID: string; readonly id: string }
  readonly config?: FallbackConfig
  readonly configDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly connectedProviders?: ReadonlySet<string>
}): readonly string[] {
  const config = input.config ?? getFallbackConfig(input.configDir)
  if (!config.enabled) return []
  const primaryKey = input.primary ? formatModelKey(input.primary.providerID, input.primary.id) : undefined

  if (config.fallbackModels.length > 0) {
    const availableSet = new Set(input.available.map((m) => formatModelKey(m.providerID, m.id)))
    return config.fallbackModels.filter((spec) => spec !== primaryKey && availableSet.has(spec))
  }

  return buildAutoFallbackChain({
    available: input.available,
    primary: input.primary,
    env: input.env,
    connectedProviders: input.connectedProviders,
  })
}

export function selectNextFallbackModel(input: {
  readonly available: ReadonlyArray<FallbackModelLike>
  readonly primary: { readonly providerID: string; readonly id: string }
  readonly attempted: ReadonlySet<string>
  readonly config?: FallbackConfig
  readonly configDir?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly connectedProviders?: ReadonlySet<string>
  readonly maxModels?: number
  readonly now?: number
}): { readonly providerID: string; readonly modelID: string; readonly key: string } | undefined {
  const maxModels = input.maxModels ?? MAX_FALLBACK_MODELS_PER_REQUEST
  if (input.attempted.size >= maxModels) return undefined
  const now = input.now ?? Date.now()
  const chain = resolveFallbackChain({
    available: input.available,
    primary: input.primary,
    config: input.config,
    configDir: input.configDir,
    env: input.env,
    connectedProviders: input.connectedProviders,
  })
  for (const key of chain) {
    if (input.attempted.has(key)) continue
    if (isModelOnCooldown(key, now)) continue
    const parsed = parseModelSpec(key)
    if (!parsed) continue
    return { ...parsed, key }
  }
  return undefined
}

/**
 * Ensures OpenRouter :free and openrouter/free fallback models never request > 8192 max_tokens,
 * avoiding OpenRouter credit-limit rejections on free tier accounts.
 */
export function applySafeFallbackLimits<
  T extends { readonly ref: { readonly providerID: string; readonly id: string }; readonly limit: Model.Info["limit"] },
>(resolved: T): T {
  if (resolved.ref.providerID !== "openrouter" || !isOpenRouterFreeModel(resolved.ref.id)) return resolved
  const currentOut = resolved.limit.output
  const safeOut = currentOut > 0 ? Math.min(currentOut, OPENROUTER_FREE_MAX_TOKENS) : OPENROUTER_FREE_MAX_TOKENS
  if (safeOut === currentOut) return resolved
  return {
    ...resolved,
    limit: {
      ...resolved.limit,
      output: safeOut,
    },
  }
}

export function formatFallbackNotice(targetModel: string, reason: FallbackReason): string {
  return `Fallback → ${targetModel} (reason: ${reason})`
}

export function formatExhaustedFallbackError(failures: readonly FallbackAttemptFailure[]): string {
  const lines = [`All fallback models failed (${failures.length}/${failures.length}):`]
  for (const failure of failures) {
    const cleanMsg = failure.message.replace(/\s+/g, " ").trim().slice(0, 180)
    lines.push(`- ${failure.model} [${failure.reason}]: ${cleanMsg}`)
  }
  lines.push("Configure chain with /fallback or switch models with /models.")
  return lines.join("\n")
}

export function executeFallbackCommand(
  input: string | undefined,
  options?: {
    readonly configDir?: string
    readonly available?: ReadonlyArray<FallbackModelLike>
    readonly primary?: { readonly providerID: string; readonly id: string }
    readonly env?: Readonly<Record<string, string | undefined>>
  },
): FallbackCommandResult {
  const trimmed = (input ?? "").trim()
  const [sub = "status", ...rest] = trimmed.split(/\s+/)
  const cmd = sub.toLowerCase()
  const arg = rest.join(" ").trim()
  const configDir = options?.configDir

  if (!trimmed || cmd === "status" || cmd === "list") {
    const config = getFallbackConfig(configDir)
    const mode = config.fallbackModels.length > 0 ? "manual" : "auto"
    const effective =
      config.fallbackModels.length > 0
        ? config.fallbackModels
        : options?.available
          ? buildAutoFallbackChain({
              available: options.available,
              primary: options.primary,
              env: options.env,
            })
          : []
    const chainText = effective.length > 0 ? effective.join(" → ") : "(none detected — set API keys or /fallback add)"
    return {
      ok: true,
      variant: config.enabled ? "info" : "warning",
      title: `Fallback: ${config.enabled ? "ON" : "OFF"} (${mode})`,
      message: `Chain: ${chainText}\nMax ${MAX_FALLBACK_MODELS_PER_REQUEST} models/request · Config: ${resolveFallbackConfigPath(configDir)}`,
      config,
    }
  }

  if (cmd === "on" || cmd === "enable") {
    const config = setFallbackConfig({ enabled: true }, configDir)
    return {
      ok: true,
      variant: "success",
      title: "Fallback: ON",
      message: "Seamless provider auto-fallback enabled.",
      config,
    }
  }

  if (cmd === "off" || cmd === "disable") {
    const config = setFallbackConfig({ enabled: false }, configDir)
    return {
      ok: true,
      variant: "warning",
      title: "Fallback: OFF",
      message: "Provider auto-fallback disabled.",
      config,
    }
  }

  if (cmd === "add") {
    if (!arg || !isValidModelSpec(arg)) {
      const config = getFallbackConfig(configDir)
      return {
        ok: false,
        variant: "warning",
        title: "Usage: /fallback add <provider/model>",
        message: "Example: /fallback add openrouter/qwen/qwen3-coder:free",
        config,
      }
    }
    const { added, config } = addFallbackModel(arg, configDir)
    return {
      ok: true,
      variant: added ? "success" : "info",
      title: added ? "Fallback model added" : "Fallback model already in chain",
      message: `Chain: ${config.fallbackModels.join(" → ")}`,
      config,
    }
  }

  if (cmd === "remove" || cmd === "rm" || cmd === "del") {
    if (!arg) {
      const config = getFallbackConfig(configDir)
      return {
        ok: false,
        variant: "warning",
        title: "Usage: /fallback remove <provider/model>",
        message: "Provide a model id to remove from the fallback chain.",
        config,
      }
    }
    const { removed, config } = removeFallbackModel(arg, configDir)
    return {
      ok: removed,
      variant: removed ? "success" : "warning",
      title: removed ? "Fallback model removed" : "Model not found in fallback chain",
      message:
        config.fallbackModels.length > 0
          ? `Chain: ${config.fallbackModels.join(" → ")}`
          : "Manual chain is empty (auto-chain active).",
      config,
    }
  }

  if (cmd === "reset" || cmd === "clear" || cmd === "auto") {
    const config = resetFallbackModels(configDir)
    return {
      ok: true,
      variant: "success",
      title: "Fallback chain reset",
      message: "Cleared manual fallbackModels; using automatic provider chain.",
      config,
    }
  }

  const config = getFallbackConfig(configDir)
  return {
    ok: false,
    variant: "warning",
    title: "Usage: /fallback",
    message: "Expected: /fallback status | on | off | add <provider/model> | remove <provider/model> | reset",
    config,
  }
}
