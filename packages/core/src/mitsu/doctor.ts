import fs from "node:fs"
import path from "node:path"
import { resolveAuditsDir } from "./audit-state.js"
import { checkGhEnvironment } from "./ci-pr.js"
import { detectClipboardImageTool } from "./clipboard-attach.js"
import { detectDbCapabilities } from "./db.js"
import { checkGitWorktreeSupport } from "./duel.js"
import { getLazyMcpManager } from "./lazy-mcp.js"
import { loadProjectMemory, MAX_MEMORY_TOKENS } from "./memory.js"
import { detectBrowserEngine } from "./peek.js"
import { resolveMitsuConfigDir } from "./provider-errors.js"
import { detectReTools } from "./rev.js"
import { detectOptionalSecurityRuleTools } from "./rule.js"
import { getUndoStorageStats } from "./undo.js"
import { detectVoiceRecorder, resolveEffectiveSttBackend } from "./voice.js"
import { resolvePreCommitHookPath } from "./precommit-hook.js"
import { checkDockerStatus } from "./sandbox.js"
import { detectDiagnosticTools, type ToolAvailability } from "./tools-bridge.js"
import {
  getUpstreamProtocolVersionInfo,
  refreshUpstreamProtocolVersion,
  type UpstreamProtocolVersionInfo,
} from "./upstream-protocol-version.js"

export const MITSUCODE_VERSION = "1.0.0"

export interface ProviderLatencyCheck {
  readonly name: string
  readonly url: string
  readonly reachable: boolean
  readonly status?: number
  readonly latencyMs: number
  readonly error?: string
}

export interface DoctorReport {
  readonly version: string
  readonly opencodeProtocol: UpstreamProtocolVersionInfo
  readonly coldStartMs: number
  readonly paths: {
    readonly configDir: string
    readonly auditsDir: string
    readonly workspaceMitsuDir: string
  }
  readonly providers: readonly ProviderLatencyCheck[]
  readonly tools: readonly ToolAvailability[]
  readonly docker: {
    readonly available: boolean
    readonly version?: string
    readonly message: string
  }
  readonly preCommitHook: {
    readonly gitRepo: boolean
    readonly installed: boolean
    readonly path: string
  }
  readonly capabilities: {
    readonly browser: string | null
    readonly clipboardImage: string | null
    readonly ghCli: boolean
    readonly reTools: readonly string[]
    readonly mcpConnected: number
    readonly memoryTokens: number
    readonly memoryMaxTokens: number
    readonly undoSnapshots: number
    readonly undoBytes: number
    readonly dbClients: readonly string[]
    readonly gitWorktree: boolean
    readonly secRuleTools: Readonly<Record<"tshark" | "nuclei" | "yara" | "sigma", boolean>>
    readonly voiceRecorder: string | null
    readonly voiceStt: string
  }
}

const PROVIDER_ENDPOINTS: ReadonlyArray<{ readonly name: string; readonly url: string }> = [
  { name: "OpenCode", url: "https://opencode.ai" },
  { name: "OpenRouter", url: "https://openrouter.ai/api/v1/models" },
  { name: "Gemini", url: "https://generativelanguage.googleapis.com" },
  { name: "Groq", url: "https://api.groq.com" },
  { name: "Ollama", url: "http://localhost:11434/v1/models" },
  { name: "OSV.dev", url: "https://api.osv.dev" },
]

async function probeEndpoint(
  name: string,
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<ProviderLatencyCheck> {
  const start = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchFn(url, { method: "HEAD", signal: controller.signal })
    return {
      name,
      url,
      reachable: true,
      status: res.status,
      latencyMs: Math.round(performance.now() - start),
    }
  } catch (err) {
    return {
      name,
      url,
      reachable: false,
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

export async function runDoctor(
  workspaceRoot = process.cwd(),
  options?: {
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
    readonly skipNetwork?: boolean
    readonly startMs?: number
  },
): Promise<DoctorReport> {
  const root = path.resolve(workspaceRoot)
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? 2_000
  const startMs = options?.startMs ?? performance.now()

  const providers = options?.skipNetwork
    ? PROVIDER_ENDPOINTS.map((p) => ({
        name: p.name,
        url: p.url,
        reachable: false,
        latencyMs: 0,
        error: "skipped (--offline)",
      }))
    : await Promise.all(PROVIDER_ENDPOINTS.map((p) => probeEndpoint(p.name, p.url, fetchFn, timeoutMs)))

  const opencodeProtocol = options?.skipNetwork
    ? getUpstreamProtocolVersionInfo()
    : await refreshUpstreamProtocolVersion({
        force: false,
        fetchImpl: fetchFn,
        timeoutMs: Math.max(timeoutMs, 3_000),
      })

  const tools = detectDiagnosticTools()
  const docker = checkDockerStatus()

  const gitDir = path.join(root, ".git")
  const resolvedHookPath = resolvePreCommitHookPath(root)
  const hookPath = resolvedHookPath ?? path.join(gitDir, "hooks", "pre-commit")
  let hookInstalled = false
  try {
    if (fs.existsSync(hookPath)) {
      const stat = fs.statSync(hookPath)
      hookInstalled = process.platform === "win32" ? stat.isFile() : Boolean(stat.mode & 0o111)
    }
  } catch {
    hookInstalled = false
  }

  const browser = detectBrowserEngine()
  const clip = detectClipboardImageTool()
  const gh = checkGhEnvironment(root)
  const reTools = detectReTools()
  const mcpMgr = getLazyMcpManager()
  mcpMgr.syncFromDisk(root)
  const mcpConnected = mcpMgr.listServers().filter((s) => s.state === "connected").length
  const memState = loadProjectMemory(root)
  const undoStats = getUndoStorageStats(root)
  const dbCaps = detectDbCapabilities()
  const worktreeSupport = checkGitWorktreeSupport(root)
  const secRuleTools = detectOptionalSecurityRuleTools()
  const voiceRec = detectVoiceRecorder()
  const voiceStt = resolveEffectiveSttBackend()

  return {
    version: MITSUCODE_VERSION,
    opencodeProtocol,
    coldStartMs: Math.max(1, Math.round(performance.now() - startMs)),
    paths: {
      configDir: resolveMitsuConfigDir(),
      auditsDir: resolveAuditsDir(),
      workspaceMitsuDir: path.join(root, ".mitsucode"),
    },
    providers,
    tools,
    docker,
    preCommitHook: {
      gitRepo: fs.existsSync(gitDir),
      installed: hookInstalled,
      path: hookPath,
    },
    capabilities: {
      browser: browser ? `${browser.name} (${browser.engine})` : null,
      clipboardImage: clip.tool,
      ghCli: gh.ghInstalled && gh.authenticated,
      reTools,
      mcpConnected,
      memoryTokens: memState.estimatedTokens,
      memoryMaxTokens: MAX_MEMORY_TOKENS,
      undoSnapshots: undoStats.undoCount,
      undoBytes: undoStats.totalBytes,
      dbClients: dbCaps.clients,
      gitWorktree: worktreeSupport.ok,
      secRuleTools,
      voiceRecorder: voiceRec?.tool ?? null,
      voiceStt: voiceStt.backend === "none" ? "not configured" : `${voiceStt.backend} (${voiceStt.reason})`,
    },
  }
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = [
    `MitsuCode Doctor — v${report.version}`,
    "========================================",
    `Version        : ${report.version}`,
    `OpenCode protocol version: ${report.opencodeProtocol.version} (${report.opencodeProtocol.source})`,
    `Cold Start     : ${report.coldStartMs}ms`,
    `Config Dir     : ${report.paths.configDir}`,
    `Audits Dir     : ${report.paths.auditsDir}`,
    `Workspace Dir  : ${report.paths.workspaceMitsuDir}`,
    `Docker Sandbox : ${report.docker.available ? `OK (${report.docker.version})` : report.docker.message}`,
    `Git Pre-Commit : ${!report.preCommitHook.gitRepo ? "not a git repo" : report.preCommitHook.installed ? "installed & executable" : "not installed (run /guard hook install)"}`,
    `Peek Browser   : ${report.capabilities.browser ?? "not found (install Chrome/Chromium/Edge)"}`,
    `Clipboard IMG  : ${report.capabilities.clipboardImage ?? "none (install wl-paste/xclip/pngpaste)"}`,
    `GitHub CLI (gh): ${report.capabilities.ghCli ? "OK (authenticated)" : "not ready (install gh & run gh auth login)"}`,
    `RE Tools (/rev): ${report.capabilities.reTools.join(", ") || "native TS parser only"}`,
    `Lazy MCP (/mcp): ${report.capabilities.mcpConnected} connected`,
    `Project Memory : ${report.capabilities.memoryTokens} / ${report.capabilities.memoryMaxTokens} tokens`,
    `Undo Snapshots : ${report.capabilities.undoSnapshots} (${Math.round(report.capabilities.undoBytes / 1024)} KB)`,
    `DB Inspector   : bun:sqlite (builtin)${report.capabilities.dbClients.length > 0 ? ` + ${report.capabilities.dbClients.join(", ")}` : ""}`,
    `Duel Worktrees : ${report.capabilities.gitWorktree ? "OK (git worktree ready)" : "not a git repo"}`,
    `Sec Engines    : 0-token native (tshark:${report.capabilities.secRuleTools.tshark ? "OK" : "-"} nuclei:${report.capabilities.secRuleTools.nuclei ? "OK" : "-"} yara:${report.capabilities.secRuleTools.yara ? "OK" : "-"} sigma:${report.capabilities.secRuleTools.sigma ? "OK" : "-"})`,
    `Voice (/voice) : rec=${report.capabilities.voiceRecorder ?? "none"} · stt=${report.capabilities.voiceStt}`,
    "",
    "Provider Reachability & Latency:",
    ...report.providers.map((p) =>
      p.reachable
        ? `  [OK]   ${p.name.padEnd(12)} ${String(p.latencyMs).padStart(4)}ms  (HTTP ${p.status})`
        : `  [DOWN] ${p.name.padEnd(12)} ${String(p.latencyMs).padStart(4)}ms  (${p.error ?? "unreachable"})`,
    ),
    "",
    `Diagnostic CLI Tools (${report.tools.filter((t) => t.available).length}/${report.tools.length}):`,
    `  Available: ${report.tools.filter((t) => t.available).map((t) => t.name).join(", ") || "none"}`,
    `  Missing  : ${report.tools.filter((t) => !t.available).map((t) => t.name).join(", ") || "none"}`,
  ]
  return lines.join("\n")
}

export function formatDoctorToast(report: DoctorReport): { readonly title: string; readonly message: string } {
  const upProviders = report.providers.filter((p) => p.reachable).length
  const availTools = report.tools.filter((t) => t.available).length
  return {
    title: `MitsuCode Doctor v${report.version} (${report.coldStartMs}ms)`,
    message: `Providers: ${upProviders}/${report.providers.length} · Tools: ${availTools}/${report.tools.length} · Docker: ${report.docker.available ? "OK" : "OFF"} · Hook: ${report.preCommitHook.installed ? "ON" : "OFF"}`,
  }
}
