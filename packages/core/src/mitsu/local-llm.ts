import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export type LocalLlmRuntime = "ollama" | "vllm" | "lmstudio"

export interface LocalLlmEndpoint {
  readonly id: LocalLlmRuntime
  readonly name: string
  readonly baseUrl: string
  readonly enabled: boolean
}

export interface LocalLlmProbeResult {
  readonly id: LocalLlmRuntime
  readonly baseUrl: string
  readonly reachable: boolean
  readonly latencyMs: number
  readonly models: string[]
  readonly error?: string
}

export const DEFAULT_LOCAL_LLM_ENDPOINTS: readonly LocalLlmEndpoint[] = [
  { id: "ollama", name: "Ollama", baseUrl: "http://localhost:11434/v1", enabled: true },
  { id: "vllm", name: "vLLM", baseUrl: "http://localhost:8000/v1", enabled: false },
  { id: "lmstudio", name: "LM Studio", baseUrl: "http://localhost:1234/v1", enabled: false },
]

export function localLlmConfigPath(configDir?: string): string {
  const base =
    configDir ??
    process.env.MITSUCODE_CONFIG_DIR?.trim() ??
    (process.env.XDG_CONFIG_HOME?.trim()
      ? path.join(process.env.XDG_CONFIG_HOME.trim(), "mitsucode")
      : path.join(os.homedir(), ".config", "mitsucode"))
  return path.join(base, "local-llm.json")
}

export function loadLocalLlmEndpoints(configDir?: string): LocalLlmEndpoint[] {
  const file = localLlmConfigPath(configDir)
  try {
    if (!fs.existsSync(file)) return [...DEFAULT_LOCAL_LLM_ENDPOINTS]
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    if (!Array.isArray(parsed)) return [...DEFAULT_LOCAL_LLM_ENDPOINTS]
    return parsed.filter(
      (item): item is LocalLlmEndpoint =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as LocalLlmEndpoint).baseUrl === "string" &&
        typeof (item as LocalLlmEndpoint).id === "string",
    )
  } catch {
    return [...DEFAULT_LOCAL_LLM_ENDPOINTS]
  }
}

export function saveLocalLlmEndpoints(endpoints: readonly LocalLlmEndpoint[], configDir?: string): LocalLlmEndpoint[] {
  const file = localLlmConfigPath(configDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const copy = [...endpoints]
  fs.writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`, "utf8")
  return copy
}

export async function probeLocalLlmEndpoint(
  endpoint: Pick<LocalLlmEndpoint, "id" | "baseUrl">,
  options?: { readonly fetchImpl?: typeof fetch; readonly timeoutMs?: number },
): Promise<LocalLlmProbeResult> {
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? 2_000
  const start = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const url = `${endpoint.baseUrl.replace(/\/+$/, "")}/models`
  try {
    const res = await fetchFn(url, { method: "GET", signal: controller.signal })
    const latencyMs = Date.now() - start
    if (!res.ok) {
      return {
        id: endpoint.id,
        baseUrl: endpoint.baseUrl,
        reachable: false,
        latencyMs,
        models: [],
        error: `HTTP ${res.status}`,
      }
    }
    const body = (await res.json()) as { data?: Array<{ id?: string }> }
    const models = Array.isArray(body.data)
      ? body.data.map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0)
      : []
    return {
      id: endpoint.id,
      baseUrl: endpoint.baseUrl,
      reachable: true,
      latencyMs,
      models,
    }
  } catch (err) {
    return {
      id: endpoint.id,
      baseUrl: endpoint.baseUrl,
      reachable: false,
      latencyMs: Date.now() - start,
      models: [],
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}
