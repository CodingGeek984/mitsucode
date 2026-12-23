import { spawn, type ChildProcess } from "child_process"
import fs from "fs"
import path from "path"
import { buildSymbolMap, renderSymbolMapSlice } from "./symbol-map.js"

export type LiveStatus = "stopped" | "starting" | "running" | "error"

export type DetectedErrorLanguage = "ts-js" | "python" | "go" | "bundler" | "unknown"

export interface ErrorLocation {
  readonly file: string
  readonly line?: number
  readonly column?: number
}

export interface ParsedLiveError {
  readonly fingerprint: string
  readonly language: DetectedErrorLanguage
  readonly summary: string
  readonly locations: readonly ErrorLocation[]
  readonly raw: string
  readonly timestamp: number
}

export interface LiveServerState {
  readonly status: LiveStatus
  readonly command: string | null
  readonly cwd: string
  readonly pid: number | null
  readonly port: number | null
  readonly autoFix: boolean
  readonly startedAt: number | null
  readonly lastError: ParsedLiveError | null
  readonly fixAttempts: number
  readonly maxFixAttempts: number
}

export interface LiveStartOptions {
  readonly command?: string
  readonly cwd: string
  readonly maxLogLines?: number
  readonly debounceMs?: number
  readonly maxFixAttempts?: number
  readonly autoFix?: boolean
  readonly onError?: (err: ParsedLiveError, shouldAutoFix: boolean) => void
  readonly onStatusChange?: (state: LiveServerState) => void
}

export const DEFAULT_MAX_LOG_LINES = 300
export const DEFAULT_DEBOUNCE_MS = 1500
export const MAX_AUTO_FIX_ATTEMPTS = 3

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "")
}

export class RingLogBuffer {
  private readonly maxLines: number
  private lines: string[] = []

  constructor(maxLines = DEFAULT_MAX_LOG_LINES) {
    this.maxLines = Math.max(10, maxLines)
  }

  push(chunk: string): void {
    const clean = stripAnsi(chunk)
    const parts = clean.split(/\r?\n/)
    for (const line of parts) {
      if (line.length === 0) continue
      this.lines.push(line)
    }
    if (this.lines.length > this.maxLines) {
      this.lines = this.lines.slice(this.lines.length - this.maxLines)
    }
  }

  getLines(limit?: number): readonly string[] {
    if (!limit || limit >= this.lines.length) return [...this.lines]
    return this.lines.slice(this.lines.length - limit)
  }

  clear(): void {
    this.lines = []
  }

  get size(): number {
    return this.lines.length
  }
}

/**
 * Auto-detects the best dev-server command for a workspace from MITSU.md,
 * package.json, pyproject.toml, or go.mod.
 */
export function detectDevCommand(workspaceRoot: string): string | null {
  const root = path.resolve(workspaceRoot)

  // 1. Check MITSU.md for explicit dev command
  const mitsuMdPath = path.join(root, "MITSU.md")
  if (fs.existsSync(mitsuMdPath)) {
    try {
      const content = fs.readFileSync(mitsuMdPath, "utf8")
      const explicitMatch = content.match(/^\s*(?:DEV_CMD|dev_cmd|Dev command)\s*[:=]\s*`?([^`\n]+)`?/im)
      if (explicitMatch?.[1]?.trim()) {
        return explicitMatch[1].trim()
      }
    } catch {
      // ignore read errors
    }
  }

  // 2. Check package.json
  const pkgPath = path.join(root, "package.json")
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>
      }
      const scripts = pkg.scripts ?? {}
      const runner = detectNodeRunner(root)
      if (typeof scripts.dev === "string" && scripts.dev.trim()) {
        return `${runner} run dev`
      }
      if (typeof scripts.start === "string" && scripts.start.trim()) {
        return `${runner} run start`
      }
    } catch {
      // ignore malformed package.json
    }
  }

  // 3. Check pyproject.toml
  const pyprojectPath = path.join(root, "pyproject.toml")
  if (fs.existsSync(pyprojectPath)) {
    try {
      const content = fs.readFileSync(pyprojectPath, "utf8").toLowerCase()
      if (content.includes("uvicorn") || content.includes("fastapi")) {
        const entry = fs.existsSync(path.join(root, "app", "main.py")) ? "app.main:app" : "main:app"
        return `uvicorn ${entry} --reload`
      }
      if (content.includes("flask")) {
        return "flask run --debug"
      }
      if (content.includes("django")) {
        return "python manage.py runserver"
      }
    } catch {
      // ignore
    }
  }

  // 4. Check go.mod
  if (fs.existsSync(path.join(root, "go.mod"))) {
    return "go run ."
  }

  return null
}

function detectNodeRunner(root: string): "bun" | "pnpm" | "yarn" | "npm" {
  if (fs.existsSync(path.join(root, "bun.lock")) || fs.existsSync(path.join(root, "bun.lockb"))) {
    return "bun"
  }
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) {
    return "pnpm"
  }
  if (fs.existsSync(path.join(root, "yarn.lock"))) {
    return "yarn"
  }
  return "npm"
}

export function detectPortFromOutput(text: string): number | null {
  const clean = stripAnsi(text)
  const patterns = [
    /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i,
    /\b(?:listening|running|started|ready|serving)\s+(?:on|at)\s+(?:https?:\/\/)?(?:[\w.-]+:)?(\d{2,5})\b/i,
    /\bport\s*[:=]?\s*(\d{2,5})\b/i,
  ]
  for (const re of patterns) {
    const m = clean.match(re)
    if (m?.[1]) {
      const port = Number(m[1])
      if (Number.isInteger(port) && port >= 80 && port <= 65535) {
        return port
      }
    }
  }
  return null
}

const ERROR_PATTERNS: Array<{ language: DetectedErrorLanguage; re: RegExp }> = [
  // TypeScript compiler errors
  { language: "ts-js", re: /error TS\d+:\s*.+/i },
  // Bundler errors (Vite / Next / Webpack / Bun)
  { language: "bundler", re: /\[vite\].*(?:error|failed)/i },
  { language: "bundler", re: /(?:Failed to compile|Module not found:|Build failed|Transform failed)/i },
  // JS/TS runtime errors
  {
    language: "ts-js",
    re: /\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError):\s*.+/,
  },
  // Python tracebacks & errors
  { language: "python", re: /Traceback \(most recent call last\):/ },
  {
    language: "python",
    re: /\b(?:ModuleNotFoundError|ImportError|IndentationError|NameError|AttributeError|KeyError|ValueError|ZeroDivisionError|RuntimeError):\s*.+/,
  },
  // Go compile & runtime errors
  { language: "go", re: /\.go:\d+:\d+:\s*.+/ },
  { language: "go", re: /^panic:\s*.+/m },
]

export function parseRuntimeError(rawChunk: string, now = Date.now()): ParsedLiveError | null {
  const clean = stripAnsi(rawChunk).trim()
  if (!clean) return null

  let matchedLanguage: DetectedErrorLanguage | null = null
  let summaryLine = ""

  for (const { language, re } of ERROR_PATTERNS) {
    const match = clean.match(re)
    if (match) {
      matchedLanguage = language
      summaryLine = match[0].trim()
      break
    }
  }

  if (!matchedLanguage) return null

  const locations = extractErrorLocations(clean)
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)

  // For Python tracebacks, prefer the final exception line as summary
  if (matchedLanguage === "python" && summaryLine.startsWith("Traceback")) {
    const lastLine = lines[lines.length - 1]
    if (lastLine && lastLine !== summaryLine) {
      summaryLine = lastLine
    }
  }

  const primaryLoc = locations[0]
  const normalizedSummary = summaryLine.replace(/\s+/g, " ").slice(0, 180)
  const fingerprint = `${matchedLanguage}|${primaryLoc ? `${primaryLoc.file}:${primaryLoc.line ?? 0}` : "unknown"}|${normalizedSummary}`

  return {
    fingerprint,
    language: matchedLanguage,
    summary: normalizedSummary,
    locations,
    raw: lines.slice(0, 25).join("\n"),
    timestamp: now,
  }
}

export function extractErrorLocations(cleanText: string): ErrorLocation[] {
  const seen = new Set<string>()
  const out: ErrorLocation[] = []

  const pushLoc = (file: string, line?: number, column?: number) => {
    const trimmed = file.trim().replace(/^file:\/\//, "")
    if (!trimmed || trimmed.startsWith("node:") || trimmed.includes("node_modules")) return
    const key = `${trimmed}:${line ?? ""}:${column ?? ""}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ file: trimmed, line, column })
  }

  // Python: File "/path/to/file.py", line 42
  for (const m of cleanText.matchAll(/File "([^"]+\.py)", line (\d+)/g)) {
    pushLoc(m[1]!, Number(m[2]))
  }

  // TS/JS/Go/Bundler: path/to/file.ts:12:5 or (path/to/file.tsx:12:5) or file.ts(12,5)
  for (const m of cleanText.matchAll(
    /([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx|mjs|cjs|go|py|vue|svelte)):(\d+)(?::(\d+))?/g,
  )) {
    pushLoc(m[1]!, Number(m[2]), m[3] ? Number(m[3]) : undefined)
  }

  // tsc format: src/foo.ts(12,5): error TS2304
  for (const m of cleanText.matchAll(/([A-Za-z0-9_./\\-]+\.(?:ts|tsx|js|jsx))\((\d+),(\d+)\)/g)) {
    pushLoc(m[1]!, Number(m[2]), Number(m[3]))
  }

  return out.slice(0, 5)
}

export class ErrorDeduplicator {
  private readonly debounceMs: number
  private readonly maxAttempts: number
  private lastSeenAt = new Map<string, number>()
  private attemptCounts = new Map<string, number>()

  constructor(debounceMs = DEFAULT_DEBOUNCE_MS, maxAttempts = MAX_AUTO_FIX_ATTEMPTS) {
    this.debounceMs = debounceMs
    this.maxAttempts = maxAttempts
  }

  /**
   * Records an error and returns whether it should trigger an auto-fix.
   */
  record(error: ParsedLiveError): {
    readonly debounced: boolean
    readonly limitReached: boolean
    readonly attempts: number
    readonly shouldAutoFix: boolean
  } {
    const prevTime = this.lastSeenAt.get(error.fingerprint)
    if (prevTime !== undefined && error.timestamp - prevTime < this.debounceMs) {
      const attempts = this.attemptCounts.get(error.fingerprint) ?? 0
      return { debounced: true, limitReached: attempts >= this.maxAttempts, attempts, shouldAutoFix: false }
    }

    this.lastSeenAt.set(error.fingerprint, error.timestamp)
    const current = this.attemptCounts.get(error.fingerprint) ?? 0
    if (current >= this.maxAttempts) {
      return { debounced: false, limitReached: true, attempts: current, shouldAutoFix: false }
    }

    const next = current + 1
    this.attemptCounts.set(error.fingerprint, next)
    return { debounced: false, limitReached: false, attempts: next, shouldAutoFix: true }
  }

  getAttempts(fingerprint: string): number {
    return this.attemptCounts.get(fingerprint) ?? 0
  }

  reset(): void {
    this.lastSeenAt.clear()
    this.attemptCounts.clear()
  }
}

export async function buildLiveAutoFixPrompt(
  workspaceRoot: string,
  error: ParsedLiveError,
): Promise<string> {
  const root = path.resolve(workspaceRoot)
  const snippets: string[] = []

  for (const loc of error.locations.slice(0, 3)) {
    const abs = path.isAbsolute(loc.file) ? loc.file : path.resolve(root, loc.file)
    if (!fs.existsSync(abs)) continue
    try {
      const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/)
      const targetLine = loc.line ?? 1
      const start = Math.max(0, targetLine - 8)
      const end = Math.min(lines.length, targetLine + 8)
      const excerpt = lines
        .slice(start, end)
        .map((l, idx) => `${start + idx + 1}: ${l}`)
        .join("\n")
      snippets.push(`### ${path.relative(root, abs)}${loc.line ? `:${loc.line}` : ""}\n\`\`\`\n${excerpt}\n\`\`\``)
    } catch {
      // ignore unreadable files
    }
  }

  let mapContext = ""
  try {
    const snapshot = buildSymbolMap(root)
    const rendered = renderSymbolMapSlice(snapshot.files, 600)
    if (rendered) {
      mapContext = `\n### Repo Symbol Map (/map)\n${rendered}`
    }
  } catch {
    // ignore map errors
  }

  return [
    "[LIVE AUTO-FIX — RUNTIME/BUILD ERROR DETECTED]",
    `Language: ${error.language}`,
    `Error: ${error.summary}`,
    "",
    "Raw trace:",
    "```",
    error.raw,
    "```",
    snippets.length > 0 ? `\nRelevant code:\n${snippets.join("\n\n")}` : "",
    mapContext,
    "",
    "Fix this error with the minimal surgical edit and wait for the dev server to reload.",
  ]
    .filter(Boolean)
    .join("\n")
}

export class LiveServerManager {
  private child: ChildProcess | null = null
  private logs: RingLogBuffer
  private deduplicator: ErrorDeduplicator
  private state: LiveServerState
  private onErrorCb?: (err: ParsedLiveError, shouldAutoFix: boolean) => void
  private onStatusChangeCb?: (state: LiveServerState) => void
  private cleanupRegistered = false

  constructor(cwd = process.cwd()) {
    this.logs = new RingLogBuffer(DEFAULT_MAX_LOG_LINES)
    this.deduplicator = new ErrorDeduplicator(DEFAULT_DEBOUNCE_MS, MAX_AUTO_FIX_ATTEMPTS)
    this.state = {
      status: "stopped",
      command: null,
      cwd: path.resolve(cwd),
      pid: null,
      port: null,
      autoFix: true,
      startedAt: null,
      lastError: null,
      fixAttempts: 0,
      maxFixAttempts: MAX_AUTO_FIX_ATTEMPTS,
    }
  }

  getState(): LiveServerState {
    return { ...this.state }
  }

  getLogs(limit = 50): readonly string[] {
    return this.logs.getLines(limit)
  }

  setAutoFix(enabled: boolean): LiveServerState {
    this.state = { ...this.state, autoFix: enabled }
    this.onStatusChangeCb?.(this.getState())
    return this.getState()
  }

  start(options: LiveStartOptions): LiveServerState {
    if (this.child) {
      this.stop()
    }

    const cwd = path.resolve(options.cwd)
    const command = options.command?.trim() || detectDevCommand(cwd)
    if (!command) {
      throw new Error("Could not auto-detect dev command. Pass one explicitly: /live start <cmd>")
    }

    this.logs = new RingLogBuffer(options.maxLogLines ?? DEFAULT_MAX_LOG_LINES)
    this.deduplicator = new ErrorDeduplicator(
      options.debounceMs ?? DEFAULT_DEBOUNCE_MS,
      options.maxFixAttempts ?? MAX_AUTO_FIX_ATTEMPTS,
    )
    this.onErrorCb = options.onError
    this.onStatusChangeCb = options.onStatusChange

    const child = spawn(command, {
      cwd,
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FORCE_COLOR: "0" },
    })

    this.child = child
    this.state = {
      status: "running",
      command,
      cwd,
      pid: child.pid ?? null,
      port: null,
      autoFix: options.autoFix ?? this.state.autoFix,
      startedAt: Date.now(),
      lastError: null,
      fixAttempts: 0,
      maxFixAttempts: options.maxFixAttempts ?? MAX_AUTO_FIX_ATTEMPTS,
    }
    this.onStatusChangeCb?.(this.getState())

    const handleChunk = (data: Buffer | string) => {
      const text = typeof data === "string" ? data : data.toString("utf8")
      this.logs.push(text)

      if (this.state.port === null) {
        const port = detectPortFromOutput(text)
        if (port !== null) {
          this.state = { ...this.state, port }
          this.onStatusChangeCb?.(this.getState())
        }
      }

      const parsed = parseRuntimeError(text)
      if (parsed) {
        const decision = this.deduplicator.record(parsed)
        this.state = {
          ...this.state,
          status: "error",
          lastError: parsed,
          fixAttempts: decision.attempts,
        }
        this.onStatusChangeCb?.(this.getState())
        if (!decision.debounced) {
          this.onErrorCb?.(parsed, this.state.autoFix && decision.shouldAutoFix)
        }
      } else if (this.state.status === "error" && /(?:compiled|reloaded|ready in|listening on|server running)/i.test(stripAnsi(text))) {
        this.state = { ...this.state, status: "running" }
        this.onStatusChangeCb?.(this.getState())
      }
    }

    child.stdout?.on("data", handleChunk)
    child.stderr?.on("data", handleChunk)

    child.on("exit", (code) => {
      if (this.child === child) {
        this.child = null
        this.state = {
          ...this.state,
          status: code === 0 || code === null ? "stopped" : "error",
          pid: null,
        }
        this.onStatusChangeCb?.(this.getState())
      }
    })

    this.registerProcessCleanup()
    return this.getState()
  }

  stop(): LiveServerState {
    const child = this.child
    this.child = null
    if (child && child.pid) {
      killProcessGroup(child.pid)
    }
    this.state = {
      ...this.state,
      status: "stopped",
      pid: null,
      port: null,
    }
    this.onStatusChangeCb?.(this.getState())
    return this.getState()
  }

  private registerProcessCleanup(): void {
    if (this.cleanupRegistered) return
    this.cleanupRegistered = true
    const cleanup = () => {
      if (this.child?.pid) {
        killProcessGroup(this.child.pid)
        this.child = null
      }
    }
    process.once("exit", cleanup)
  }
}

export function killProcessGroup(pid: number): void {
  if (!pid || pid <= 0) return
  try {
    if (process.platform !== "win32") {
      // Negative PID targets the entire process group
      process.kill(-pid, "SIGTERM")
    } else {
      process.kill(pid, "SIGTERM")
    }
  } catch {
    try {
      process.kill(pid, "SIGTERM")
    } catch {
      // already exited
    }
  }
}

export function formatLiveStatusBadge(state: LiveServerState): string | null {
  if (state.status === "stopped") return null
  if (state.status === "error") {
    return state.port ? `LIVE: error :${state.port}` : "LIVE: error"
  }
  return state.port ? `LIVE: running :${state.port}` : `LIVE: ${state.status}`
}

let globalLiveManager: LiveServerManager | null = null

export function getLiveServerManager(cwd?: string): LiveServerManager {
  if (!globalLiveManager) {
    globalLiveManager = new LiveServerManager(cwd)
  }
  return globalLiveManager
}
