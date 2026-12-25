import { spawnSync } from "child_process"
import fs from "fs"
import path from "path"
import { resolveMitsuConfigDir } from "./provider-errors.js"
import { MITSU_MD_FILENAME } from "./project-init.js"

export const MAX_VERIFY_ITERATIONS = 3
export const DEFAULT_VERIFY_TIMEOUT_MS = 120_000
export const MAX_VERIFY_ERROR_CHARS = 3_500

export interface VerifyConfig {
  readonly autoVerify: boolean
  readonly maxIterations: number
}

export interface DetectedVerifyCheck {
  readonly label: string
  readonly command: string
  readonly source: "MITSU.md" | "package.json" | "pyproject.toml" | "go.mod" | "Cargo.toml" | "custom"
}

export interface VerifyCheckOutcome {
  readonly label: string
  readonly command: string
  readonly ok: boolean
  readonly exitCode: number
  readonly durationMs: number
  readonly output: string
}

export interface VerifyRunResult {
  readonly ok: boolean
  readonly durationMs: number
  readonly checks: readonly VerifyCheckOutcome[]
  readonly summary: string
  readonly errorDigest: string
}

export interface VerifyLoopDecision {
  readonly action: "pass" | "fix" | "limit-reached" | "no-checks"
  readonly iteration: number
  readonly maxIterations: number
  readonly prompt?: string
  readonly message: string
}

export const DEFAULT_VERIFY_CONFIG: VerifyConfig = {
  autoVerify: false,
  maxIterations: MAX_VERIFY_ITERATIONS,
}

const listeners = new Set<(config: VerifyConfig) => void>()
const loopIterations = new Map<string, number>()

export function resolveVerifyConfigPath(configDir?: string): string {
  return path.join(resolveMitsuConfigDir(configDir), "verify.json")
}

export function getVerifyConfig(configDir?: string): VerifyConfig {
  const file = resolveVerifyConfigPath(configDir)
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<VerifyConfig>
      const maxIter =
        typeof parsed.maxIterations === "number" && Number.isFinite(parsed.maxIterations)
          ? Math.max(1, Math.min(MAX_VERIFY_ITERATIONS, Math.floor(parsed.maxIterations)))
          : MAX_VERIFY_ITERATIONS
      return {
        autoVerify: typeof parsed.autoVerify === "boolean" ? parsed.autoVerify : DEFAULT_VERIFY_CONFIG.autoVerify,
        maxIterations: maxIter,
      }
    }
  } catch {
    // Fall back to defaults.
  }
  return { ...DEFAULT_VERIFY_CONFIG }
}

export function setVerifyConfig(patch: Partial<VerifyConfig>, configDir?: string): VerifyConfig {
  const current = getVerifyConfig(configDir)
  const next: VerifyConfig = {
    autoVerify: typeof patch.autoVerify === "boolean" ? patch.autoVerify : current.autoVerify,
    maxIterations:
      typeof patch.maxIterations === "number" && Number.isFinite(patch.maxIterations)
        ? Math.max(1, Math.min(MAX_VERIFY_ITERATIONS, Math.floor(patch.maxIterations)))
        : current.maxIterations,
  }
  const file = resolveVerifyConfigPath(configDir)
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  } catch {
    // Keep going if disk write fails.
  }
  for (const listener of listeners) listener(next)
  return next
}

export function subscribeVerifyConfig(listener: (config: VerifyConfig) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function detectNodePm(root: string, pkg: Record<string, unknown>): string {
  if (typeof pkg.packageManager === "string") {
    const pm = pkg.packageManager.split("@")[0]?.trim()
    if (pm) return pm
  }
  if (fs.existsSync(path.join(root, "bun.lock")) || fs.existsSync(path.join(root, "bun.lockb"))) return "bun"
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm"
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn"
  return "npm"
}

function runScriptCommand(pm: string, script: string): string {
  if (pm === "bun") return `bun run ${script}`
  if (pm === "pnpm") return `pnpm ${script}`
  if (pm === "yarn") return `yarn ${script}`
  return `npm run ${script}`
}

function parseMitsuMdChecks(content: string): DetectedVerifyCheck[] {
  const checks: DetectedVerifyCheck[] = []
  const seen = new Set<string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    // Match lines like `- **typecheck**: \`bun run typecheck\`` or `- **verify**: \`pytest\``
    const m = /^[-*]\s+\*\*(verify|typecheck|test|lint|check)\*\*\s*:\s*`([^`]+)`/i.exec(line)
    if (!m) continue
    const label = m[1]!.toLowerCase()
    const command = m[2]!.trim()
    if (!command || seen.has(command)) continue
    seen.add(command)
    checks.push({ label, command, source: "MITSU.md" })
  }
  return checks
}

export function detectVerifyCommands(workspaceRoot: string): DetectedVerifyCheck[] {
  const root = path.resolve(workspaceRoot)
  const checks: DetectedVerifyCheck[] = []
  const seen = new Set<string>()
  const add = (check: DetectedVerifyCheck) => {
    if (seen.has(check.command)) return
    seen.add(check.command)
    checks.push(check)
  }

  // 1. MITSU.md explicit verification commands take priority
  const mitsuPath = path.join(root, MITSU_MD_FILENAME)
  if (fs.existsSync(mitsuPath)) {
    try {
      const parsed = parseMitsuMdChecks(fs.readFileSync(mitsuPath, "utf8"))
      for (const item of parsed) add(item)
      if (checks.length > 0) return checks
    } catch {
      // Ignore unreadable MITSU.md
    }
  }

  // 2. package.json (Node/Bun/TS)
  const pkgPath = path.join(root, "package.json")
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>
      const pm = detectNodePm(root, pkg)
      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, unknown>) : {}
      for (const key of ["typecheck", "lint", "test"] as const) {
        const body = typeof scripts[key] === "string" ? scripts[key].trim() : ""
        if (!body) continue
        if (key === "test" && /do not run tests from root|no test specified/i.test(body)) continue
        add({ label: key, command: runScriptCommand(pm, key), source: "package.json" })
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // 3. pyproject.toml / requirements.txt (Python)
  const pyprojectPath = path.join(root, "pyproject.toml")
  if (fs.existsSync(pyprojectPath)) {
    try {
      const raw = fs.readFileSync(pyprojectPath, "utf8")
      if (/\bruff\b/i.test(raw)) add({ label: "lint", command: "ruff check .", source: "pyproject.toml" })
      if (/\bpytest\b/i.test(raw)) add({ label: "test", command: "pytest -q", source: "pyproject.toml" })
      if (checks.length === 0) add({ label: "test", command: "pytest -q", source: "pyproject.toml" })
    } catch {
      // Ignore unreadable pyproject.toml
    }
  }

  // 4. go.mod (Go)
  if (fs.existsSync(path.join(root, "go.mod"))) {
    add({ label: "test", command: "go test ./...", source: "go.mod" })
  }

  // 5. Cargo.toml (Rust)
  if (fs.existsSync(path.join(root, "Cargo.toml"))) {
    add({ label: "check", command: "cargo check", source: "Cargo.toml" })
  }

  return checks
}

export function compressVerifyOutput(output: string, maxChars = MAX_VERIFY_ERROR_CHARS): string {
  const cleaned = output.replace(/\u001b\[[0-9;]*m/g, "").trim()
  if (cleaned.length <= maxChars) return cleaned

  const lines = cleaned.split(/\r?\n/)
  const important = lines.filter((line) =>
    /(?:error|fail|✗|✘|exception|traceback|TS\d{4,5}|expected|received|panic:|assert)/i.test(line),
  )
  const picked = important.length > 0 ? important.slice(0, 45) : lines.slice(-45)
  const combined = picked.join("\n")
  if (combined.length <= maxChars) return combined
  return `${combined.slice(0, maxChars - 32)}\n... [truncated verify output]`
}

export type VerifyCommandRunner = (
  command: string,
  cwd: string,
  timeoutMs: number,
) => { readonly exitCode: number; readonly output: string; readonly durationMs: number }

export const defaultVerifyRunner: VerifyCommandRunner = (command, cwd, timeoutMs) => {
  const started = Date.now()
  const proc = spawnSync(command, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  const durationMs = Math.max(1, Date.now() - started)
  const stdout = typeof proc.stdout === "string" ? proc.stdout : ""
  const stderr = typeof proc.stderr === "string" ? proc.stderr : ""
  const combined = [stdout, stderr].filter(Boolean).join("\n").trim()
  const exitCode = typeof proc.status === "number" ? proc.status : 1
  return {
    exitCode,
    output: combined || (proc.error ? String(proc.error.message) : ""),
    durationMs,
  }
}

export function formatDurationSeconds(durationMs: number): string {
  return `${(durationMs / 1000).toFixed(1)}s`
}

export function runVerification(
  workspaceRoot: string,
  options?: {
    readonly commands?: readonly DetectedVerifyCheck[]
    readonly customCommand?: string
    readonly timeoutMs?: number
    readonly runner?: VerifyCommandRunner
  },
): VerifyRunResult {
  const root = path.resolve(workspaceRoot)
  const runner = options?.runner ?? defaultVerifyRunner
  const timeoutMs = options?.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS
  const checksToRun: readonly DetectedVerifyCheck[] = options?.customCommand?.trim()
    ? [{ label: "custom", command: options.customCommand.trim(), source: "custom" }]
    : (options?.commands ?? detectVerifyCommands(root))

  if (checksToRun.length === 0) {
    return {
      ok: true,
      durationMs: 0,
      checks: [],
      summary: "No verification commands detected (add scripts to package.json, pyproject.toml, go.mod, or MITSU.md).",
      errorDigest: "",
    }
  }

  const outcomes: VerifyCheckOutcome[] = []
  let totalDuration = 0
  for (const check of checksToRun) {
    const res = runner(check.command, root, timeoutMs)
    totalDuration += res.durationMs
    outcomes.push({
      label: check.label,
      command: check.command,
      ok: res.exitCode === 0,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      output: res.output,
    })
    if (res.exitCode !== 0) break
  }

  const failed = outcomes.filter((item) => !item.ok)
  if (failed.length === 0) {
    return {
      ok: true,
      durationMs: totalDuration,
      checks: outcomes,
      summary: `✓ Verified in ${formatDurationSeconds(totalDuration)} (${outcomes.map((o) => o.label).join(" + ")}, 0 tokens)`,
      errorDigest: "",
    }
  }

  const digestParts = failed.map((item) => {
    const compressed = compressVerifyOutput(item.output)
    return `Command failed: \`${item.command}\` (exit ${item.exitCode})\n\`\`\`\n${compressed}\n\`\`\``
  })
  const errorDigest = digestParts.join("\n\n")
  return {
    ok: false,
    durationMs: totalDuration,
    checks: outcomes,
    summary: `✗ Verification failed in ${formatDurationSeconds(totalDuration)} (${failed.map((f) => f.label).join(", ")})`,
    errorDigest,
  }
}

export function buildVerifyFixPrompt(result: VerifyRunResult, iteration: number, maxIterations: number): string {
  return [
    `[Auto-Verify ${iteration}/${maxIterations}] Local verification failed. Fix the root cause cleanly and keep the diff minimal:`,
    "",
    result.errorDigest,
    "",
    "After fixing, re-verify the failing check so everything passes cleanly.",
  ].join("\n")
}

export function getVerifyLoopIteration(key: string): number {
  return loopIterations.get(key) ?? 0
}

export function resetVerifyLoop(key: string): void {
  loopIterations.delete(key)
}

/**
 * Evaluates a verification run against the hard iteration ceiling (default 3)
 * to prevent infinite self-repair loops.
 */
export function evaluateVerifyLoopStep(
  key: string,
  result: VerifyRunResult,
  maxIterations = MAX_VERIFY_ITERATIONS,
): VerifyLoopDecision {
  const ceiling = Math.max(1, Math.min(MAX_VERIFY_ITERATIONS, Math.floor(maxIterations)))
  if (result.checks.length === 0) {
    resetVerifyLoop(key)
    return {
      action: "no-checks",
      iteration: 0,
      maxIterations: ceiling,
      message: result.summary,
    }
  }
  if (result.ok) {
    resetVerifyLoop(key)
    return {
      action: "pass",
      iteration: 0,
      maxIterations: ceiling,
      message: result.summary,
    }
  }

  const nextIteration = getVerifyLoopIteration(key) + 1
  if (nextIteration > ceiling) {
    resetVerifyLoop(key)
    return {
      action: "limit-reached",
      iteration: ceiling,
      maxIterations: ceiling,
      message: `Auto-Verify stopped after ${ceiling} failed repair attempt(s) to prevent an infinite loop. Inspect the last error manually.`,
    }
  }

  loopIterations.set(key, nextIteration)
  return {
    action: "fix",
    iteration: nextIteration,
    maxIterations: ceiling,
    prompt: buildVerifyFixPrompt(result, nextIteration, ceiling),
    message: `${result.summary} — sending compressed errors to agent (attempt ${nextIteration}/${ceiling}).`,
  }
}
