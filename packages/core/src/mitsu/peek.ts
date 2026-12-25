import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { getLiveServerManager, stripAnsi } from "./live.js"
import { resolveBinaryPath, terminateProcessTree } from "./platform.js"
import { buildSymbolMap, renderSymbolMapSlice } from "./symbol-map.js"

export const MAX_PEEK_EVENTS = 150
export const MAX_PEEK_FIX_ATTEMPTS = 3

export type PeekEventKind = "console.error" | "console.warning" | "exception" | "network.error" | "network.failed"

export interface PeekEvent {
  readonly id: number
  readonly kind: PeekEventKind
  readonly timestamp: number
  readonly message: string
  readonly url?: string
  readonly line?: number
  readonly column?: number
  readonly status?: number
  readonly count: number
  readonly fingerprint: string
}

export interface DetectedBrowser {
  readonly engine: "cdp" | "playwright"
  readonly name: string
  readonly path?: string
}

export interface PeekState {
  readonly active: boolean
  readonly url: string | null
  readonly browser: DetectedBrowser | null
  readonly pid: number | null
  readonly cdpPort: number | null
  readonly liveSync: boolean
  readonly fixAttempts: number
  readonly lastScreenshotPath: string | null
  readonly eventCount: number
  readonly errorCount: number
}

export interface PeekFixPlan {
  readonly ok: boolean
  readonly prompt?: string
  readonly screenshotPath?: string
  readonly attempts: number
  readonly message: string
}

const LINUX_BROWSER_BINS = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "msedge",
  "brave-browser",
] as const

const MACOS_BROWSER_PATHS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
] as const

const WINDOWS_BROWSER_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
] as const

export function detectBrowserEngine(options?: {
  readonly platform?: NodeJS.Platform
  readonly resolveBin?: (cmd: string) => string | undefined
  readonly existsSync?: (p: string) => boolean
}): DetectedBrowser | null {
  const platform = options?.platform ?? process.platform
  const resolveBin = options?.resolveBin ?? resolveBinaryPath
  const exists = options?.existsSync ?? fs.existsSync

  if (platform === "darwin") {
    for (const candidate of MACOS_BROWSER_PATHS) {
      if (exists(candidate)) {
        return { engine: "cdp", name: path.basename(candidate), path: candidate }
      }
    }
  } else if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA
    const extra = localAppData
      ? [
          path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : []
    for (const candidate of [...WINDOWS_BROWSER_PATHS, ...extra]) {
      if (exists(candidate)) {
        return { engine: "cdp", name: path.basename(candidate), path: candidate }
      }
    }
  }

  for (const bin of LINUX_BROWSER_BINS) {
    const found = resolveBin(bin)
    if (found) {
      return { engine: "cdp", name: bin, path: found }
    }
  }

  // Optional playwright-core / playwright detection (never throws)
  try {
    const req = require.resolve
    for (const pkg of ["playwright-core", "playwright"]) {
      try {
        const resolved = req(pkg)
        if (resolved) return { engine: "playwright", name: pkg, path: resolved }
      } catch {
        // not installed
      }
    }
  } catch {
    // ignore
  }

  return null
}

export function formatMissingBrowserHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") {
    return "No Chromium/Chrome/Edge browser found for /peek. Install Google Chrome or run `brew install --cask chromium`."
  }
  if (platform === "win32") {
    return "No Chrome/Edge browser found for /peek. Install Microsoft Edge or Google Chrome (`winget install Google.Chrome`)."
  }
  return "No Chromium/Chrome/Edge browser found for /peek. Install Chromium (`sudo apt install chromium` or `sudo pacman -S chromium`) or Google Chrome."
}

export function resolvePeekUrlFromLive(explicitUrl?: string): string | null {
  if (explicitUrl?.trim()) {
    const raw = explicitUrl.trim()
    if (/^https?:\/\//i.test(raw)) return raw
    if (/^\d{2,5}$/.test(raw)) return `http://127.0.0.1:${raw}`
    if (/^[a-z0-9.-]+:\d{2,5}(\/.*)?$/i.test(raw)) return `http://${raw}`
    return `http://${raw}`
  }

  const live = getLiveServerManager()
  const state = live.getState()
  if (state.port) {
    return `http://127.0.0.1:${state.port}`
  }
  const lines = live.getLogs(40)
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i]?.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})(?:\/[^\s)]*)?/i)
    if (m?.[0]) {
      return m[0].replace("0.0.0.0", "127.0.0.1")
    }
  }
  return null
}

export function ensureGitExcludePeek(workspaceRoot: string): void {
  const excludePath = path.join(path.resolve(workspaceRoot), ".git", "info", "exclude")
  try {
    if (!fs.existsSync(path.dirname(excludePath))) return
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : ""
    if (existing.includes(".mitsu/peek/")) return
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""
    fs.appendFileSync(excludePath, `${prefix}.mitsu/peek/\n`, "utf8")
  } catch {
    // Non-git repo or read-only .git/info/exclude
  }
}

export class PeekEventRingBuffer {
  private readonly maxEvents: number
  private events: PeekEvent[] = []
  private nextId = 1

  constructor(maxEvents = MAX_PEEK_EVENTS) {
    this.maxEvents = Math.max(10, maxEvents)
  }

  push(input: Omit<PeekEvent, "id" | "count" | "fingerprint">): PeekEvent {
    const cleanMsg = stripAnsi(input.message).replace(/\s+/g, " ").trim().slice(0, 500)
    const fingerprint = `${input.kind}|${input.url ?? ""}|${input.line ?? ""}|${input.status ?? ""}|${cleanMsg.slice(0, 120)}`
    const existingIdx = this.events.findIndex((e) => e.fingerprint === fingerprint)
    if (existingIdx >= 0) {
      const prev = this.events[existingIdx]!
      const updated: PeekEvent = {
        ...prev,
        timestamp: input.timestamp,
        count: prev.count + 1,
      }
      this.events.splice(existingIdx, 1)
      this.events.push(updated)
      return updated
    }
    const created: PeekEvent = {
      id: this.nextId++,
      kind: input.kind,
      timestamp: input.timestamp,
      message: cleanMsg,
      url: input.url,
      line: input.line,
      column: input.column,
      status: input.status,
      count: 1,
      fingerprint,
    }
    this.events.push(created)
    if (this.events.length > this.maxEvents) {
      this.events = this.events.slice(this.events.length - this.maxEvents)
    }
    return created
  }

  list(filter?: "all" | "console" | "network" | "errors"): readonly PeekEvent[] {
    if (!filter || filter === "all") return [...this.events]
    if (filter === "console") {
      return this.events.filter((e) => e.kind === "console.error" || e.kind === "console.warning" || e.kind === "exception")
    }
    if (filter === "network") {
      return this.events.filter((e) => e.kind === "network.error" || e.kind === "network.failed")
    }
    return this.events.filter((e) => e.kind !== "console.warning")
  }

  clear(): void {
    this.events = []
  }

  get size(): number {
    return this.events.length
  }
}

export function parseCdpEvent(msg: {
  readonly method?: string
  readonly params?: Record<string, unknown>
}): Omit<PeekEvent, "id" | "count" | "fingerprint"> | null {
  const method = msg.method
  const params = msg.params ?? {}
  const now = Date.now()

  if (method === "Runtime.consoleAPICalled") {
    const type = String(params.type ?? "")
    if (type !== "error" && type !== "warning") return null
    const args = Array.isArray(params.args) ? (params.args as Array<Record<string, unknown>>) : []
    const text = args
      .map((a) => {
        if (typeof a.value === "string") return a.value
        if (a.value !== undefined) return JSON.stringify(a.value)
        if (typeof a.description === "string") return a.description
        return String(a.type ?? "")
      })
      .filter(Boolean)
      .join(" ")
    const stack = params.stackTrace as { callFrames?: Array<{ url?: string; lineNumber?: number; columnNumber?: number }> } | undefined
    const frame = stack?.callFrames?.[0]
    return {
      kind: type === "error" ? "console.error" : "console.warning",
      timestamp: now,
      message: text || `console.${type}`,
      url: frame?.url,
      line: typeof frame?.lineNumber === "number" ? frame.lineNumber + 1 : undefined,
      column: typeof frame?.columnNumber === "number" ? frame.columnNumber + 1 : undefined,
    }
  }

  if (method === "Runtime.exceptionThrown") {
    const details = (params.exceptionDetails ?? {}) as {
      text?: string
      url?: string
      lineNumber?: number
      columnNumber?: number
      exception?: { description?: string; value?: unknown }
    }
    const text = details.exception?.description || details.text || "Uncaught exception"
    return {
      kind: "exception",
      timestamp: now,
      message: text,
      url: details.url,
      line: typeof details.lineNumber === "number" ? details.lineNumber + 1 : undefined,
      column: typeof details.columnNumber === "number" ? details.columnNumber + 1 : undefined,
    }
  }

  if (method === "Network.responseReceived") {
    const response = (params.response ?? {}) as { status?: number; statusText?: string; url?: string }
    const status = typeof response.status === "number" ? response.status : 0
    if (status < 400) return null
    return {
      kind: "network.error",
      timestamp: now,
      message: `HTTP ${status} ${response.statusText ?? ""}`.trim(),
      url: response.url,
      status,
    }
  }

  if (method === "Network.loadingFailed") {
    const errorText = String(params.errorText ?? "Network request failed")
    const canceled = Boolean(params.canceled)
    if (canceled) return null
    return {
      kind: "network.failed",
      timestamp: now,
      message: errorText,
      url: typeof params.blockedReason === "string" ? `blocked:${params.blockedReason}` : undefined,
    }
  }

  return null
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function waitForCdpTarget(port: number, timeoutMs = 8_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1_500) })
      if (res.ok) {
        const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>
        const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
      }
    } catch {
      // retry until Chrome binds CDP port
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for headless browser CDP endpoint on port ${port}`)
}

export class PeekSessionManager {
  private proc: ChildProcess | null = null
  private ws: WebSocket | null = null
  private profileDir: string | null = null
  private cdpPort: number | null = null
  private browser: DetectedBrowser | null = null
  private currentUrl: string | null = null
  private liveSync = false
  private fixAttempts = 0
  private lastScreenshotPath: string | null = null
  private cmdId = 1
  private pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>()
  private readonly buffer = new PeekEventRingBuffer(MAX_PEEK_EVENTS)

  getState(): PeekState {
    const errors = this.buffer.list("errors")
    return {
      active: this.proc !== null && this.ws !== null,
      url: this.currentUrl,
      browser: this.browser,
      pid: this.proc?.pid ?? null,
      cdpPort: this.cdpPort,
      liveSync: this.liveSync,
      fixAttempts: this.fixAttempts,
      lastScreenshotPath: this.lastScreenshotPath,
      eventCount: this.buffer.size,
      errorCount: errors.length,
    }
  }

  setLiveSync(enabled: boolean): boolean {
    this.liveSync = enabled
    return this.liveSync
  }

  getEvents(filter?: "all" | "console" | "network" | "errors"): readonly PeekEvent[] {
    return this.buffer.list(filter)
  }

  recordEvent(evt: Omit<PeekEvent, "id" | "count" | "fingerprint">): PeekEvent {
    return this.buffer.push(evt)
  }

  clearEvents(): void {
    this.buffer.clear()
  }

  private sendCdp(method: string, params?: Record<string, unknown>, timeoutMs = 8_000): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP WebSocket is not connected"))
    }
    const id = this.cmdId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command ${method} timed out`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer)
          resolve(val)
        },
        reject: (err) => {
          clearTimeout(timer)
          reject(err)
        },
      })
      this.ws!.send(JSON.stringify({ id, method, params: params ?? {} }))
    })
  }

  async start(url: string, workspaceRoot = process.cwd()): Promise<{ readonly ok: boolean; readonly message: string }> {
    const detected = detectBrowserEngine()
    if (!detected || detected.engine !== "cdp" || !detected.path) {
      return { ok: false, message: formatMissingBrowserHint() }
    }

    await this.stop()
    this.buffer.clear()
    this.fixAttempts = 0
    this.browser = detected
    this.currentUrl = url

    const port = await allocateFreePort()
    this.cdpPort = port
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-peek-profile-"))
    ensureGitExcludePeek(workspaceRoot)

    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${this.profileDir}`,
      "--window-size=1280,800",
      "about:blank",
    ]

    this.proc = spawn(detected.path, args, {
      stdio: "ignore",
      detached: process.platform !== "win32",
      shell: false,
    })

    try {
      const wsUrl = await waitForCdpTarget(port)
      await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl)
        this.ws = ws
        ws.onopen = () => resolve()
        ws.onerror = () => reject(new Error("Failed to open CDP WebSocket"))
        ws.onmessage = (event) => {
          try {
            const payload = JSON.parse(String(event.data)) as {
              id?: number
              result?: Record<string, unknown>
              error?: { message?: string }
              method?: string
              params?: Record<string, unknown>
            }
            if (typeof payload.id === "number") {
              const entry = this.pending.get(payload.id)
              if (entry) {
                this.pending.delete(payload.id)
                if (payload.error) entry.reject(new Error(payload.error.message ?? "CDP error"))
                else entry.resolve(payload.result ?? {})
              }
              return
            }
            const parsed = parseCdpEvent(payload)
            if (parsed) this.buffer.push(parsed)
          } catch {
            // ignore malformed CDP frame
          }
        }
        ws.onclose = () => {
          for (const [, p] of this.pending) p.reject(new Error("CDP WebSocket closed"))
          this.pending.clear()
        }
      })

      await this.sendCdp("Runtime.enable")
      await this.sendCdp("Network.enable")
      await this.sendCdp("Page.enable")
      await this.sendCdp("Page.navigate", { url })
      await new Promise((r) => setTimeout(r, 800))

      const errors = this.buffer.list("errors")
      return {
        ok: true,
        message: `Connected to ${url} via ${detected.name} (CDP :${port}). Captured ${this.buffer.size} event(s), ${errors.length} error(s).`,
      }
    } catch (err) {
      await this.stop()
      return {
        ok: false,
        message: `Failed to start /peek browser: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  async captureScreenshot(workspaceRoot = process.cwd()): Promise<{ readonly ok: boolean; readonly path?: string; readonly message: string }> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return { ok: false, message: "No active /peek session. Start one with `/peek <url>` first." }
    }
    try {
      ensureGitExcludePeek(workspaceRoot)
      const res = await this.sendCdp("Page.captureScreenshot", { format: "png", fromSurface: true }, 10_000)
      const data = typeof res.data === "string" ? res.data : ""
      if (!data) return { ok: false, message: "Browser returned empty screenshot data." }
      const outDir = path.join(path.resolve(workspaceRoot), ".mitsu", "peek")
      fs.mkdirSync(outDir, { recursive: true })
      const outPath = path.join(outDir, "latest.png")
      fs.writeFileSync(outPath, Buffer.from(data, "base64"))
      this.lastScreenshotPath = outPath
      return { ok: true, path: outPath, message: `Screenshot saved to ${outPath}` }
    } catch (err) {
      return { ok: false, message: `Screenshot failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  async getPageSnippet(): Promise<{ readonly title: string; readonly domSnippet: string }> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return { title: "", domSnippet: "" }
    }
    try {
      const res = await this.sendCdp("Runtime.evaluate", {
        expression: `JSON.stringify({ title: document.title, text: (document.body?.innerText || "").slice(0, 600) })`,
        returnByValue: true,
      })
      const val = (res.result as { value?: string } | undefined)?.value
      if (typeof val === "string") {
        const parsed = JSON.parse(val) as { title?: string; text?: string }
        return { title: parsed.title ?? "", domSnippet: parsed.text ?? "" }
      }
    } catch {
      // ignore DOM eval failure
    }
    return { title: "", domSnippet: "" }
  }

  async buildFixPlan(workspaceRoot = process.cwd(), options?: { readonly supportsVision?: boolean }): Promise<PeekFixPlan> {
    if (this.fixAttempts >= MAX_PEEK_FIX_ATTEMPTS) {
      return {
        ok: false,
        attempts: this.fixAttempts,
        message: `Auto-fix limit reached (${MAX_PEEK_FIX_ATTEMPTS}/${MAX_PEEK_FIX_ATTEMPTS}). Run \`/peek <url>\` to reset or fix manually.`,
      }
    }
    const errors = this.buffer.list("errors")
    if (errors.length === 0) {
      return { ok: false, attempts: this.fixAttempts, message: "No browser errors captured to fix." }
    }

    this.fixAttempts++
    let screenshotPath: string | undefined
    if (options?.supportsVision && this.ws?.readyState === WebSocket.OPEN) {
      const shot = await this.captureScreenshot(workspaceRoot)
      if (shot.ok && shot.path) screenshotPath = shot.path
    }

    const snippet = await this.getPageSnippet()
    const mapRes = buildSymbolMap(workspaceRoot)
    const mapSlice = renderSymbolMapSlice(mapRes.files, 400)
    const lines = [
      `[PEEK AUTO-FIX attempt ${this.fixAttempts}/${MAX_PEEK_FIX_ATTEMPTS}]`,
      `Target URL: ${this.currentUrl ?? "unknown"}`,
      ...(snippet.title ? [`Page title: ${snippet.title}`] : []),
      "",
      "Captured browser errors:",
      ...errors.slice(-15).map((e) => {
        const loc = e.url ? ` (${e.url}${e.line ? `:${e.line}` : ""})` : ""
        const repeat = e.count > 1 ? ` [x${e.count}]` : ""
        return `- [${e.kind}]${repeat} ${e.message}${loc}`
      }),
      ...(snippet.domSnippet ? ["", "Visible page text excerpt:", snippet.domSnippet.slice(0, 400)] : []),
      ...(mapSlice ? ["", "Relevant workspace symbols (/map):", mapSlice] : []),
      "",
      "Fix the root cause of these frontend/browser errors with minimal surgical edits, then verify.",
    ]

    return {
      ok: true,
      prompt: lines.join("\n"),
      screenshotPath,
      attempts: this.fixAttempts,
      message: `Prepared /peek fix prompt (attempt ${this.fixAttempts}/${MAX_PEEK_FIX_ATTEMPTS}).`,
    }
  }

  async stop(): Promise<void> {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // ignore
      }
      this.ws = null
    }
    if (this.proc?.pid) {
      terminateProcessTree(this.proc.pid)
    }
    this.proc = null
    this.cdpPort = null
    if (this.profileDir) {
      try {
        fs.rmSync(this.profileDir, { recursive: true, force: true })
      } catch {
        // ignore cleanup errors
      }
      this.profileDir = null
    }
  }
}

let singleton: PeekSessionManager | null = null
let exitHookRegistered = false

export function getPeekManager(): PeekSessionManager {
  if (!singleton) {
    singleton = new PeekSessionManager()
    if (!exitHookRegistered) {
      exitHookRegistered = true
      process.once("exit", () => {
        void singleton?.stop()
      })
    }
  }
  return singleton
}

export function formatPeekEventsReport(events: readonly PeekEvent[], title = "Peek Telemetry"): string {
  if (events.length === 0) return `${title}: no events recorded.`
  const lines = [`${title} (${events.length} event${events.length === 1 ? "" : "s"}):`]
  for (const e of events.slice(-25)) {
    const loc = e.url ? ` · ${e.url}${e.line ? `:${e.line}` : ""}` : ""
    const rep = e.count > 1 ? ` (x${e.count})` : ""
    lines.push(`  #${e.id} [${e.kind}]${rep} ${e.message}${loc}`)
  }
  return lines.join("\n")
}
