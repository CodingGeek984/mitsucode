import { spawnSync } from "node:child_process"
import { getGuardMode } from "./guardrails.js"
import { getOpenSummary, mergeScanResults, type OpenFindingsSummary } from "./findings-store.js"
import { createFindingId, type Finding } from "./scanner.js"
import { checkActiveTargetScope } from "./target-scope.js"

export const DIAGNOSTIC_TOOLS = [
  "dig",
  "whois",
  "openssl",
  "curl",
  "nmap",
  "nuclei",
  "ffuf",
  "subfinder",
  "httpx",
  "sherlock",
] as const

export type DiagnosticToolName = (typeof DIAGNOSTIC_TOOLS)[number]

export interface ToolAvailability {
  readonly name: DiagnosticToolName
  readonly available: boolean
  readonly path?: string
  readonly category: "passive" | "active"
}

export interface ToolRunResult {
  readonly ok: boolean
  readonly blocked: boolean
  readonly tool: DiagnosticToolName
  readonly target: string
  readonly command: string
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly findings: readonly Finding[]
  readonly summary: OpenFindingsSummary
  readonly message: string
}

const PASSIVE_TOOLS = new Set<DiagnosticToolName>(["dig", "whois", "subfinder", "sherlock"])

export function isSupportedDiagnosticTool(name: string): name is DiagnosticToolName {
  return (DIAGNOSTIC_TOOLS as readonly string[]).includes(name)
}

export function detectDiagnosticTools(
  whichImpl?: (bin: string) => string | undefined,
): ToolAvailability[] {
  const resolveBin =
    whichImpl ??
    ((bin: string) => {
      try {
        const res = spawnSync("which", [bin], { encoding: "utf8", timeout: 2_000, shell: false })
        if (res.status === 0 && res.stdout.trim()) return res.stdout.trim().split(/\r?\n/)[0]
      } catch {
        // ignore
      }
      return undefined
    })

  return DIAGNOSTIC_TOOLS.map((name) => {
    const resolved = resolveBin(name)
    return {
      name,
      available: Boolean(resolved),
      path: resolved,
      category: PASSIVE_TOOLS.has(name) ? "passive" : "active",
    }
  })
}

export function formatToolsStatus(tools: readonly ToolAvailability[]): {
  readonly title: string
  readonly message: string
} {
  const available = tools.filter((t) => t.available)
  const missing = tools.filter((t) => !t.available)
  const availStr = available.map((t) => `${t.name}✓`).join(", ") || "none"
  const missStr = missing.map((t) => `${t.name}✗`).join(", ") || "none"
  return {
    title: `Diagnostic CLI Tools (${available.length}/${tools.length} available)`,
    message: `Available: ${availStr} · Missing: ${missStr}`,
  }
}

export function runDiagnosticTool(
  workspaceRoot: string,
  tool: DiagnosticToolName,
  args: readonly string[],
  target: string,
  options?: {
    readonly guardApproved?: boolean
    readonly timeoutMs?: number
    readonly execImpl?: (
      bin: string,
      args: readonly string[],
      timeoutMs: number,
    ) => { status: number; stdout: string; stderr: string }
  },
): ToolRunResult {
  const commandStr = `${tool} ${args.join(" ")}`.trim()
  const isActive = !PASSIVE_TOOLS.has(tool)

  if (isActive) {
    const scopeCheck = checkActiveTargetScope(workspaceRoot, target)
    if (!scopeCheck.allowed) {
      return {
        ok: false,
        blocked: true,
        tool,
        target,
        command: commandStr,
        exitCode: 1,
        stdout: "",
        stderr: scopeCheck.reason,
        findings: [],
        summary: getOpenSummary([]),
        message: scopeCheck.reason,
      }
    }

    const guardMode = getGuardMode(workspaceRoot)
    if (guardMode !== "OFF" && !options?.guardApproved) {
      const reason = `[GUARD CONFIRM REQUIRED] Running active tool "${tool}" against "${target}" requires explicit GUARD approval (pass guardApproved=true or confirm prompt).`
      return {
        ok: false,
        blocked: true,
        tool,
        target,
        command: commandStr,
        exitCode: 1,
        stdout: "",
        stderr: reason,
        findings: [],
        summary: getOpenSummary([]),
        message: reason,
      }
    }
  }

  const timeoutMs = options?.timeoutMs ?? 30_000
  const execFn =
    options?.execImpl ??
    ((bin: string, binArgs: readonly string[], ms: number) => {
      const res = spawnSync(bin, [...binArgs], {
        encoding: "utf8",
        timeout: ms,
        shell: false,
        maxBuffer: 2 * 1024 * 1024,
      })
      return {
        status: res.status ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? (res.error ? res.error.message : ""),
      }
    })

  const result = execFn(tool, args, timeoutMs)
  const now = new Date().toISOString()
  const findings: Finding[] = []

  // Record notable diagnostic output lines as [TOOL] findings when relevant
  const trimmedOut = result.stdout.trim()
  if (result.status === 0 && trimmedOut.length > 0 && (tool === "nuclei" || tool === "nmap" || tool === "ffuf")) {
    findings.push({
      id: createFindingId(target, `TOOL_${tool.toUpperCase()}_OUTPUT`, trimmedOut.slice(0, 120)),
      severity: "LOW",
      category: `Diagnostic Tool Output (${tool})`,
      ruleId: `TOOL_${tool.toUpperCase()}_RESULT`,
      title: `${tool} diagnostic output recorded for ${target}`,
      file: target,
      lineStart: 1,
      lineEnd: 1,
      snippet: trimmedOut.slice(0, 400),
      description: `Executed \`${commandStr}\` against authorized target ${target}.`,
      recommendation: "Review the tool output and import structured findings with the corresponding parser.",
      reproCommand: commandStr,
      status: "OPEN",
      source: "tool",
      createdAt: now,
      updatedAt: now,
    })
  }

  const merged =
    findings.length > 0 ? mergeScanResults(workspaceRoot, [target], findings, "tool") : undefined
  const summary = getOpenSummary(merged?.findings ?? [])

  return {
    ok: result.status === 0,
    blocked: false,
    tool,
    target,
    command: commandStr,
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    findings,
    summary,
    message:
      result.status === 0
        ? `[TOOL] ${tool} completed on ${target} (${trimmedOut.split(/\r?\n/).filter(Boolean).length} lines).`
        : `[TOOL] ${tool} exited with code ${result.status}: ${result.stderr.trim().slice(0, 160)}`,
  }
}
