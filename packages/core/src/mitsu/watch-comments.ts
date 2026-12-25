import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { buildSymbolMap, renderSymbolMapSlice } from "./symbol-map.js"
import { beginUndoTransaction, captureAfterFileMutation, captureBeforeFileMutation, commitUndoTransaction } from "./undo.js"

export const WATCH_DEBOUNCE_MS = 400
export const SELF_WRITE_IGNORE_MS = 1500
export const MAX_WATCH_FILE_BYTES = 512 * 1024 // 512 KB
export const CONTEXT_WINDOW_LINES = 60

export type TriggerMode = "default" | "urgent" | "sec-audit"

export interface CommentTrigger {
  readonly filePath: string
  readonly relativePath: string
  readonly startLine: number // 1-based
  readonly endLine: number // 1-based inclusive
  readonly mode: TriggerMode
  readonly instruction: string
  readonly rawMarkerLines: readonly string[]
}

export interface WatchCommentsStatus {
  readonly running: boolean
  readonly directory: string | null
  readonly queueSize: number
  readonly processedCount: number
  readonly lastPatched: string | null
}

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", "build", ".mitsu", ".mitsucode", ".next", "target", ".turbo"])
const SINGLE_LINE_PREFIXES = [
  { re: /^(\s*\/\/\s*)@mitsu(!|-sec)?:\s*(.*)$/i, contPrefix: (indent: string) => new RegExp(`^${indent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\/\\/\\s*(.*)$`) },
  { re: /^(\s*#\s*)@mitsu(!|-sec)?:\s*(.*)$/i, contPrefix: (indent: string) => new RegExp(`^${indent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}#\\s*(.*)$`) },
  { re: /^(\s*--\s*)@mitsu(!|-sec)?:\s*(.*)$/i, contPrefix: (indent: string) => new RegExp(`^${indent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}--\\s*(.*)$`) },
]

const BLOCK_COMMENT_RE = /^\s*(?:\/\*|<!--)\s*@mitsu(!|-sec)?:\s*([\s\S]*?)(?:\*\/|-->)\s*$/i

function resolveTriggerMode(flag?: string): TriggerMode {
  if (!flag) return "default"
  const f = flag.toLowerCase()
  if (f === "!") return "urgent"
  if (f === "-sec") return "sec-audit"
  return "default"
}

export function isBinaryBuffer(bytes: Buffer): boolean {
  const len = Math.min(bytes.length, 1024)
  for (let i = 0; i < len; i++) {
    if (bytes[i] === 0) return true
  }
  return false
}

/**
 * Pure 0-token multi-language comment trigger parser.
 * Supports `// @mitsu:`, `# @mitsu:`, `-- @mitsu:`, `/* @mitsu: *\/`, `<!-- @mitsu: -->`,
 * multiline continuations, `@mitsu!:`, and `@mitsu-sec:`.
 */
export function parseCommentTriggers(
  filePath: string,
  content: string,
  workspaceRoot = process.cwd(),
): CommentTrigger[] {
  const lines = content.split(/\r?\n/)
  const rel = path.relative(path.resolve(workspaceRoot), path.resolve(filePath)).split(path.sep).join("/")
  const triggers: CommentTrigger[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!

    // 1. Single-line or multiline block comments: /* @mitsu: ... */ or <!-- @mitsu: ... -->
    const blockStart = /^\s*(\/\*|<!--)\s*@mitsu(!|-sec)?:\s*(.*)$/i.exec(line)
    if (blockStart) {
      const opener = blockStart[1]!
      const closer = opener === "/*" ? "*/" : "-->"
      const mode = resolveTriggerMode(blockStart[2])
      const singleBlock = BLOCK_COMMENT_RE.exec(line)
      if (singleBlock) {
        const instr = singleBlock[2]!.trim()
        if (instr) {
          triggers.push({
            filePath: path.resolve(filePath),
            relativePath: rel,
            startLine: i + 1,
            endLine: i + 1,
            mode,
            instruction: instr,
            rawMarkerLines: [line],
          })
        }
        i++
        continue
      }
      const collected: string[] = [blockStart[3]!.trim()]
      const rawLines: string[] = [line]
      let j = i + 1
      while (j < lines.length) {
        const l = lines[j]!
        rawLines.push(l)
        const closeIdx = l.indexOf(closer)
        if (closeIdx >= 0) {
          const beforeClose = l.slice(0, closeIdx).replace(/^\s*\*\s?/, "").trim()
          if (beforeClose) collected.push(beforeClose)
          j++
          break
        }
        const cleaned = l.replace(/^\s*\*\s?/, "").trim()
        if (cleaned) collected.push(cleaned)
        j++
      }
      const instr = collected.filter(Boolean).join(" ").trim()
      if (instr) {
        triggers.push({
          filePath: path.resolve(filePath),
          relativePath: rel,
          startLine: i + 1,
          endLine: j,
          mode,
          instruction: instr,
          rawMarkerLines: rawLines,
        })
      }
      i = j
      continue
    }

    // 2. Line comments: //, #, -- (with multiline continuation on matching indent & comment prefix)
    let matchedLine = false
    for (const spec of SINGLE_LINE_PREFIXES) {
      const m = spec.re.exec(line)
      if (!m) continue
      matchedLine = true
      const indent = /^(\s*)/.exec(line)?.[1] ?? ""
      const mode = resolveTriggerMode(m[2])
      const parts: string[] = [m[3]!.trim()]
      const rawLines: string[] = [line]
      const contRe = spec.contPrefix(indent)
      let j = i + 1
      while (j < lines.length) {
        const nextLine = lines[j]!
        if (!nextLine.trim()) break
        if (/@mitsu(!|-sec)?:/i.test(nextLine)) break
        const cm = contRe.exec(nextLine)
        if (!cm) break
        const contText = cm[1]!.trim()
        if (!contText) break
        parts.push(contText)
        rawLines.push(nextLine)
        j++
      }
      const instr = parts.filter(Boolean).join(" ").trim()
      if (instr) {
        triggers.push({
          filePath: path.resolve(filePath),
          relativePath: rel,
          startLine: i + 1,
          endLine: j,
          mode,
          instruction: instr,
          rawMarkerLines: rawLines,
        })
      }
      i = j
      break
    }

    if (!matchedLine) i++
  }

  return triggers
}

export function scanDirectoryForTriggers(workspaceRoot: string, maxFiles = 2000): CommentTrigger[] {
  const root = path.resolve(workspaceRoot)
  const found: CommentTrigger[] = []
  let visited = 0

  const walk = (dir: string) => {
    if (visited >= maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (visited >= maxFiles) return
      if (IGNORED_DIRS.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full)
      } else if (ent.isFile()) {
        visited++
        try {
          const st = fs.statSync(full)
          if (st.size === 0 || st.size > MAX_WATCH_FILE_BYTES) continue
          const buf = fs.readFileSync(full)
          if (isBinaryBuffer(buf)) continue
          const text = buf.toString("utf8")
          if (!/@mitsu/i.test(text)) continue
          found.push(...parseCommentTriggers(full, text, root))
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  walk(root)
  return found
}

/**
 * Removes the `@mitsu:` trigger comment lines from a file after patching to guarantee no infinite re-trigger loop.
 */
export function stripTriggerFromContent(content: string, trigger: CommentTrigger): string {
  const lines = content.split(/\r?\n/)
  const markerSet = new Set(trigger.rawMarkerLines.map((l) => l.trim()))
  const out = lines.filter((line, idx) => {
    const lineNo = idx + 1
    if (lineNo >= trigger.startLine && lineNo <= trigger.endLine) {
      if (/@mitsu/i.test(line) || markerSet.has(line.trim())) {
        return false
      }
    }
    return true
  })
  return out.join("\n")
}

export function buildFocusedTriggerPrompt(workspaceRoot: string, trigger: CommentTrigger): string {
  const content = fs.existsSync(trigger.filePath) ? fs.readFileSync(trigger.filePath, "utf8") : ""
  const lines = content.split(/\r?\n/)
  const winStart = Math.max(0, trigger.startLine - 1 - CONTEXT_WINDOW_LINES)
  const winEnd = Math.min(lines.length, trigger.endLine + CONTEXT_WINDOW_LINES)
  const snippet = lines
    .slice(winStart, winEnd)
    .map((l, idx) => `${String(winStart + idx + 1).padStart(4)} | ${l}`)
    .join("\n")
  const mapRes = buildSymbolMap(workspaceRoot)
  const mapSlice = renderSymbolMapSlice(mapRes.files, 300)

  return [
    `[WATCH-COMMENTS${trigger.mode === "sec-audit" ? " · SEC-AUDIT" : trigger.mode === "urgent" ? " · URGENT" : ""}]`,
    `File: ${trigger.relativePath}:${trigger.startLine}-${trigger.endLine}`,
    `Directive: ${trigger.instruction}`,
    "",
    `Focused context (lines ${winStart + 1}..${winEnd}):`,
    "```",
    snippet,
    "```",
    ...(mapSlice ? ["", mapSlice] : []),
    "",
    "Instructions:",
    "1. Apply minimal surgical edits to fulfill the @mitsu directive.",
    "2. Remove the `@mitsu:` trigger comment line(s) completely so it does not re-trigger.",
  ].join("\n")
}

export class WatchCommentsManager {
  private watchers: fs.FSWatcher[] = []
  private rootDir: string | null = null
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private recentAgentWrites = new Map<string, { readonly until: number; readonly hash: string }>()
  private queue: CommentTrigger[] = []
  private processing = false
  private processedCount = 0
  private lastPatched: string | null = null
  private onTrigger: ((trigger: CommentTrigger, prompt: string) => Promise<void> | void) | null = null

  getStatus(): WatchCommentsStatus {
    return {
      running: this.watchers.length > 0,
      directory: this.rootDir,
      queueSize: this.queue.length,
      processedCount: this.processedCount,
      lastPatched: this.lastPatched,
    }
  }

  markSelfWrite(filePath: string, content?: string): void {
    const abs = path.resolve(filePath)
    const hash = content !== undefined
      ? crypto.createHash("sha256").update(content).digest("hex")
      : fs.existsSync(abs)
        ? crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex")
        : ""
    this.recentAgentWrites.set(abs, { until: Date.now() + SELF_WRITE_IGNORE_MS, hash })
  }

  isSelfWrite(filePath: string, content: string): boolean {
    const abs = path.resolve(filePath)
    const rec = this.recentAgentWrites.get(abs)
    if (!rec) return false
    if (Date.now() > rec.until) {
      this.recentAgentWrites.delete(abs)
      return false
    }
    const hash = crypto.createHash("sha256").update(content).digest("hex")
    return hash === rec.hash
  }

  start(
    directory: string,
    options?: {
      readonly onTrigger?: (trigger: CommentTrigger, prompt: string) => Promise<void> | void
      readonly debounceMs?: number
    },
  ): { readonly ok: boolean; readonly message: string } {
    this.stop()
    const root = path.resolve(directory)
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      return { ok: false, message: `Directory not found: ${root}` }
    }
    this.rootDir = root
    this.onTrigger = options?.onTrigger ?? null
    const debounceMs = options?.debounceMs ?? WATCH_DEBOUNCE_MS

    const scheduleFile = (absFile: string) => {
      const rel = path.relative(root, absFile)
      if (!rel || rel.startsWith("..")) return
      const parts = rel.split(path.sep)
      if (parts.some((p) => IGNORED_DIRS.has(p))) return

      const prev = this.debounceTimers.get(absFile)
      if (prev) clearTimeout(prev)
      this.debounceTimers.set(
        absFile,
        setTimeout(() => {
          this.debounceTimers.delete(absFile)
          void this.inspectFile(absFile)
        }, debounceMs),
      )
    }

    try {
      const watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
        if (!filename) return
        scheduleFile(path.resolve(root, String(filename)))
      })
      this.watchers.push(watcher)
    } catch {
      // Fallback for Linux kernels/FS where recursive fs.watch is unavailable: watch root + immediate subdirs
      const dirsToWatch = [root]
      try {
        for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
          if (ent.isDirectory() && !IGNORED_DIRS.has(ent.name)) dirsToWatch.push(path.join(root, ent.name))
        }
      } catch {
        // ignore
      }
      for (const dir of dirsToWatch) {
        try {
          const w = fs.watch(dir, (_event, filename) => {
            if (!filename) return
            scheduleFile(path.resolve(dir, String(filename)))
          })
          this.watchers.push(w)
        } catch {
          // ignore unwatched dir
        }
      }
    }

    return { ok: true, message: `Watching ${root} for @mitsu: comment triggers (debounce ${debounceMs}ms).` }
  }

  private async inspectFile(absFile: string): Promise<void> {
    if (!this.rootDir || !fs.existsSync(absFile)) return
    let st: fs.Stats
    try {
      st = fs.statSync(absFile)
      if (!st.isFile() || st.size === 0 || st.size > MAX_WATCH_FILE_BYTES) return
    } catch {
      return
    }
    const buf = fs.readFileSync(absFile)
    if (isBinaryBuffer(buf)) return
    const text = buf.toString("utf8")
    if (this.isSelfWrite(absFile, text)) return
    if (!/@mitsu/i.test(text)) return

    const triggers = parseCommentTriggers(absFile, text, this.rootDir)
    if (triggers.length === 0) return

    for (const trig of triggers) {
      if (trig.mode === "urgent") this.queue.unshift(trig)
      else this.queue.push(trig)
    }
    await this.drainQueue()
  }

  private async drainQueue(): Promise<void> {
    if (this.processing || !this.rootDir) return
    this.processing = true
    try {
      while (this.queue.length > 0) {
        const trigger = this.queue.shift()!
        const started = Date.now()
        beginUndoTransaction(this.rootDir, `watch-comments ${trigger.relativePath}:${trigger.startLine}`)
        captureBeforeFileMutation(this.rootDir, trigger.filePath)
        try {
          const prompt = buildFocusedTriggerPrompt(this.rootDir, trigger)
          if (this.onTrigger) {
            await this.onTrigger(trigger, prompt)
          }
          // Ensure marker was removed to prevent infinite re-trigger loop
          if (fs.existsSync(trigger.filePath)) {
            const after = fs.readFileSync(trigger.filePath, "utf8")
            const stillHas = parseCommentTriggers(trigger.filePath, after, this.rootDir).some(
              (t) => t.instruction === trigger.instruction,
            )
            if (stillHas) {
              const cleaned = stripTriggerFromContent(after, trigger)
              fs.writeFileSync(trigger.filePath, cleaned, "utf8")
              this.markSelfWrite(trigger.filePath, cleaned)
            } else {
              this.markSelfWrite(trigger.filePath, after)
            }
          }
          captureAfterFileMutation(this.rootDir, trigger.filePath)
          this.processedCount++
          const elapsed = ((Date.now() - started) / 1000).toFixed(1)
          this.lastPatched = `[watch-comments] patched ${trigger.relativePath}:${trigger.startLine} (${elapsed}s) · /undo to revert`
        } finally {
          commitUndoTransaction(this.rootDir)
        }
      }
    } finally {
      this.processing = false
    }
  }

  stop(): void {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    for (const w of this.watchers) {
      try {
        w.close()
      } catch {
        // ignore
      }
    }
    this.watchers = []
    this.queue = []
  }
}

let singleton: WatchCommentsManager | null = null
let exitRegistered = false

export function getWatchCommentsManager(): WatchCommentsManager {
  if (!singleton) {
    singleton = new WatchCommentsManager()
    if (!exitRegistered) {
      exitRegistered = true
      process.once("exit", () => singleton?.stop())
    }
  }
  return singleton
}

export function formatTriggersScan(triggers: readonly CommentTrigger[]): string {
  if (triggers.length === 0) return "No @mitsu: comment triggers found in workspace."
  const lines = [`Found ${triggers.length} @mitsu: comment trigger(s):`]
  for (const t of triggers.slice(0, 30)) {
    const tag = t.mode === "sec-audit" ? "[SEC]" : t.mode === "urgent" ? "[!]" : ""
    lines.push(`  ${t.relativePath}:${t.startLine} ${tag} ${t.instruction}`.replace(/\s+/g, " "))
  }
  return lines.join("\n")
}
