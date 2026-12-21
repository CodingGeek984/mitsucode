import fs from "fs"
import path from "path"
import { AssistantMessage, Message, ToolMessage, type ToolResultPart } from "@mitsucode/ai/effect"
import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"
import { isEnvSecretFile, shouldIgnoreFile, toPosixPath } from "./scanner.js"

export const DEFAULT_KEEP_RECENT_STEPS = 4
export const DEFAULT_PRUNE_THRESHOLD_CHARS = 2_500
export const MAX_PINNED_FILE_CHARS = 6_000
export const MAX_TOTAL_PINNED_CHARS = 24_000

export const READ_ONLY_TOOL_NAMES = new Set(["read", "grep", "glob", "list"])

export interface PinnedFileEntry {
  readonly path: string
  readonly exists: boolean
  readonly bytes: number
}

export interface PinCommandResult {
  readonly ok: boolean
  readonly variant: "info" | "success" | "warning"
  readonly title: string
  readonly message: string
  readonly pins: readonly string[]
}

export interface SmartPruneOptions {
  readonly keepRecentSteps?: number
  readonly thresholdChars?: number
  readonly pinnedFiles?: readonly string[]
  readonly workspaceRoot?: string
}

export interface SmartPruneStats {
  readonly prunedCount: number
  readonly deduplicatedReads: number
  readonly preservedPinned: number
  readonly charsBefore: number
  readonly charsAfter: number
}

const listeners = new Set<() => void>()
const memoryPins = new Map<string, string[]>()

function notify(): void {
  for (const listener of listeners) listener()
}

export function subscribePinnedFiles(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function pinsStorePath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "pins.json")
}

export function normalizePinnedPath(workspaceRoot: string, filePath: string): string | undefined {
  const trimmed = filePath.trim().replace(/^["']|["']$/g, "")
  if (!trimmed) return undefined
  const root = path.resolve(workspaceRoot)
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(root, trimmed)
  const rel = toPosixPath(path.relative(root, resolved)).replace(/^\.\//, "")
  if (!rel || rel === "." || rel.startsWith("../") || rel === "..") return undefined
  return rel
}

export function loadPinnedFiles(workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot)
  const file = pinsStorePath(root)
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
      const raw = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object" && Array.isArray((parsed as { files?: unknown }).files)
          ? (parsed as { files: unknown[] }).files
          : []
      const normalized = Array.from(
        new Set(
          raw
            .filter((item): item is string => typeof item === "string")
            .map((item) => normalizePinnedPath(root, item))
            .filter((item): item is string => Boolean(item)),
        ),
      ).sort((a, b) => a.localeCompare(b))
      memoryPins.set(root, normalized)
      return normalized
    }
  } catch {
    // Fall back to in-memory cache.
  }
  return [...(memoryPins.get(root) ?? [])]
}

export function savePinnedFiles(workspaceRoot: string, pins: readonly string[]): string[] {
  const root = path.resolve(workspaceRoot)
  const normalized = Array.from(
    new Set(pins.map((item) => normalizePinnedPath(root, item)).filter((item): item is string => Boolean(item))),
  ).sort((a, b) => a.localeCompare(b))
  memoryPins.set(root, normalized)
  try {
    fs.mkdirSync(path.join(root, ".mitsucode"), { recursive: true })
    fs.writeFileSync(pinsStorePath(root), `${JSON.stringify({ files: normalized }, null, 2)}\n`, "utf8")
  } catch {
    // Keep in-memory state if disk write fails.
  }
  notify()
  return normalized
}

export function pinFile(workspaceRoot: string, filePath: string): PinCommandResult {
  const root = path.resolve(workspaceRoot)
  const rel = normalizePinnedPath(root, filePath)
  const existing = loadPinnedFiles(root)
  if (!rel) {
    return {
      ok: false,
      variant: "warning",
      title: "Invalid pin path",
      message: "Path must be inside the workspace directory. Usage: /pin <relative/path>",
      pins: existing,
    }
  }
  if (isEnvSecretFile(rel)) {
    return {
      ok: false,
      variant: "warning",
      title: "Pin blocked (secret file)",
      message: `Refusing to pin sensitive environment file: ${rel}`,
      pins: existing,
    }
  }
  const abs = path.join(root, rel)
  if (!fs.existsSync(abs)) {
    return {
      ok: false,
      variant: "warning",
      title: "File not found",
      message: `Cannot pin missing file: ${rel}`,
      pins: existing,
    }
  }
  let stat: fs.Stats
  try {
    stat = fs.statSync(abs)
  } catch {
    return {
      ok: false,
      variant: "warning",
      title: "File unreadable",
      message: `Cannot stat file: ${rel}`,
      pins: existing,
    }
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      variant: "warning",
      title: "Not a file",
      message: `Only files can be pinned (got directory/other): ${rel}`,
      pins: existing,
    }
  }
  if (existing.includes(rel)) {
    return {
      ok: true,
      variant: "info",
      title: "Already pinned",
      message: `${rel} is already pinned (${existing.length} total).`,
      pins: existing,
    }
  }
  const next = savePinnedFiles(root, [...existing, rel])
  return {
    ok: true,
    variant: "success",
    title: "Pinned file",
    message: `Pinned ${rel} (${next.length} pinned — protected from pruning & compaction).`,
    pins: next,
  }
}

export function unpinFile(workspaceRoot: string, filePath: string): PinCommandResult {
  const root = path.resolve(workspaceRoot)
  const existing = loadPinnedFiles(root)
  const trimmed = filePath.trim()
  if (!trimmed) {
    return {
      ok: false,
      variant: "warning",
      title: "Usage: /unpin <path>",
      message: "Provide a file path to unpin, or /unpin --all to clear all pins.",
      pins: existing,
    }
  }
  if (trimmed === "--all" || trimmed === "all") {
    const next = savePinnedFiles(root, [])
    return {
      ok: true,
      variant: "info",
      title: "Pins cleared",
      message: `Unpinned ${existing.length} file(s).`,
      pins: next,
    }
  }
  const rel = normalizePinnedPath(root, trimmed) ?? toPosixPath(trimmed).replace(/^\.\//, "")
  if (!existing.includes(rel)) {
    return {
      ok: false,
      variant: "warning",
      title: "Not pinned",
      message: `${rel} is not in pinned files.`,
      pins: existing,
    }
  }
  const next = savePinnedFiles(
    root,
    existing.filter((item) => item !== rel),
  )
  return {
    ok: true,
    variant: "success",
    title: "Unpinned file",
    message: `Removed ${rel} from pins (${next.length} remaining).`,
    pins: next,
  }
}

export function listPinnedEntries(workspaceRoot: string): PinnedFileEntry[] {
  const root = path.resolve(workspaceRoot)
  return loadPinnedFiles(root).map((rel) => {
    const abs = path.join(root, rel)
    try {
      const stat = fs.statSync(abs)
      return { path: rel, exists: stat.isFile(), bytes: stat.size }
    } catch {
      return { path: rel, exists: false, bytes: 0 }
    }
  })
}

export function formatPinsReport(workspaceRoot: string): PinCommandResult {
  const entries = listPinnedEntries(workspaceRoot)
  const pins = entries.map((e) => e.path)
  if (entries.length === 0) {
    return {
      ok: true,
      variant: "info",
      title: "Pinned Context (0)",
      message: "No pinned files. Use /pin <path> to protect files from context pruning & compaction.",
      pins,
    }
  }
  const lines = entries.map((entry) => {
    const size = entry.exists ? `${Math.max(1, Math.round(entry.bytes / 1024))} KB` : "missing"
    return `• ${entry.path} (${size})`
  })
  return {
    ok: true,
    variant: "info",
    title: `Pinned Context (${entries.length})`,
    message: lines.join("\n"),
    pins,
  }
}

const PinnedFileEntrySchema = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
})

const PinnedFilesSchema = Schema.Struct({
  files: Schema.Array(PinnedFileEntrySchema),
})

const MITSU_PINNED_KEY = Instructions.Key.make("mitsu/pinned-files")

function renderPinnedFilesBlock(data: { readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }> }): string {
  if (data.files.length === 0) return ""
  const sections = data.files.map((file) => `### ${file.path}\n\`\`\`\n${file.content}\n\`\`\``)
  return [
    "<pinned-files>",
    "The user pinned the following workspace files. Always keep them in mind; they survive context pruning and compaction.",
    "",
    sections.join("\n\n"),
    "</pinned-files>",
  ].join("\n")
}

export function buildPinnedFilesInstructions(
  workspaceRoot: string,
  maxCharsPerFile = MAX_PINNED_FILE_CHARS,
  maxTotalChars = MAX_TOTAL_PINNED_CHARS,
): Instructions.List {
  const root = path.resolve(workspaceRoot)
  const pins = loadPinnedFiles(root)
  if (pins.length === 0) return Instructions.empty

  const files: Array<{ readonly path: string; readonly content: string }> = []
  let total = 0
  for (const rel of pins) {
    if (total >= maxTotalChars) break
    if (isEnvSecretFile(rel) || shouldIgnoreFile(rel)) continue
    const abs = path.join(root, rel)
    try {
      const stat = fs.statSync(abs)
      if (!stat.isFile()) continue
      const raw = fs.readFileSync(abs, "utf8")
      if (raw.includes("\0")) continue
      const remaining = maxTotalChars - total
      const limit = Math.min(maxCharsPerFile, remaining)
      const trimmed =
        raw.length <= limit
          ? raw
          : `${raw.slice(0, Math.max(0, limit - 48)).trimEnd()}\n... [truncated pinned file to fit budget]`
      files.push({ path: rel, content: trimmed })
      total += trimmed.length
    } catch {
      // Skip unreadable pinned file.
    }
  }

  if (files.length === 0) return Instructions.empty
  return Instructions.make({
    key: MITSU_PINNED_KEY,
    codec: Schema.toCodecJson(PinnedFilesSchema),
    read: Effect.succeed({ files }),
    render: {
      initial: renderPinnedFilesBlock,
      changed: (_prev, next) => renderPinnedFilesBlock(next),
      removed: () => "Pinned files were cleared.",
    },
  })
}

interface ToolCallMeta {
  readonly name: string
  readonly filePath?: string
  readonly command?: string
}

function extractToolCallMeta(name: string, input: unknown, workspaceRoot?: string): ToolCallMeta {
  if (!input || typeof input !== "object") return { name }
  const rec = input as Record<string, unknown>
  const rawPath =
    typeof rec.filePath === "string"
      ? rec.filePath
      : typeof rec.file_path === "string"
        ? rec.file_path
        : typeof rec.path === "string"
          ? rec.path
          : typeof rec.file === "string"
            ? rec.file
            : undefined
  const normalizedPath = rawPath
    ? workspaceRoot
      ? (normalizePinnedPath(workspaceRoot, rawPath) ?? toPosixPath(rawPath).replace(/^\.\//, ""))
      : toPosixPath(rawPath).replace(/^\.\//, "")
    : undefined
  const command = typeof rec.command === "string" ? rec.command : typeof rec.cmd === "string" ? rec.cmd : undefined
  return { name, filePath: normalizedPath, command }
}

function isPinnedMatch(targetPath: string | undefined, pinnedSet: ReadonlySet<string>): boolean {
  if (!targetPath || pinnedSet.size === 0) return false
  const cleaned = toPosixPath(targetPath).replace(/^\.\//, "")
  if (pinnedSet.has(cleaned)) return true
  for (const pin of pinnedSet) {
    if (cleaned.endsWith(`/${pin}`) || pin.endsWith(`/${cleaned}`)) return true
  }
  return false
}

const EXIT_CODE_RE = /(?:exit\s*code|exited\s+with\s+code|status)\s*[:=]?\s*(-?\d+)/i
const ERROR_LINE_RE =
  /(?:\berror\b|\bfail(?:ed|ure)?\b|\bexception\b|\btraceback\b|\bpanic:|\bfatal:|\bTS\d{4,5}\b|\bSyntaxError\b|\bTypeError\b|\bReferenceError\b|\bAssertionError\b|^\s*✗|^\s*FAIL\b)/i
const PATH_LINE_RE = /(?:[\w./-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|rb|php|json|ya?ml|toml|md)(?::\d+(?::\d+)?)?)/g

export function compressToolOutputText(
  text: string,
  meta?: ToolCallMeta,
  thresholdChars = DEFAULT_PRUNE_THRESHOLD_CHARS,
): string {
  if (text.length <= thresholdChars) return text

  const lines = text.split(/\r?\n/)
  const headerParts: string[] = []
  if (meta?.name) headerParts.push(`tool=${meta.name}`)
  if (meta?.filePath) headerParts.push(`path=${meta.filePath}`)
  if (meta?.command) headerParts.push(`cmd=${meta.command.slice(0, 100)}`)

  const exitMatch = EXIT_CODE_RE.exec(text)
  if (exitMatch) headerParts.push(`exitCode=${exitMatch[1]}`)

  const paths = new Set<string>()
  for (const line of lines) {
    for (const match of line.matchAll(PATH_LINE_RE)) {
      if (paths.size >= 12) break
      paths.add(match[0])
    }
    if (paths.size >= 12) break
  }

  const errorLines: string[] = []
  const seenErr = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (!line) continue
    if (ERROR_LINE_RE.test(line) && !seenErr.has(line)) {
      seenErr.add(line)
      errorLines.push(`L${i + 1}: ${line.slice(0, 200)}`)
      if (errorLines.length >= 16) break
    }
  }

  const headLines = lines
    .slice(0, 6)
    .map((l) => l.slice(0, 180))
    .join("\n")
  const tailLines = lines
    .slice(-4)
    .map((l) => l.slice(0, 180))
    .join("\n")

  const out: string[] = [
    `[Pruned tool output${headerParts.length > 0 ? ` · ${headerParts.join(" · ")}` : ""}]`,
  ]
  if (paths.size > 0) {
    out.push(`Paths: ${Array.from(paths).join(", ")}`)
  }
  if (errorLines.length > 0) {
    out.push("Key error lines:", ...errorLines)
  } else {
    out.push("Head:", headLines)
    if (lines.length > 10) {
      out.push("...", "Tail:", tailLines)
    }
  }
  const body = out.join("\n")
  const footer = `[MitsuCode Smart Prune: ${text.length} chars → ${body.length} chars (${lines.length} lines). Re-run tool if full output is needed.]`
  return `${body}\n${footer}`
}

function getToolResultText(part: ToolResultPart): string | undefined {
  if (part.result.type === "text") return typeof part.result.value === "string" ? part.result.value : undefined
  if (part.result.type === "content" && Array.isArray(part.result.value)) {
    const texts = part.result.value.filter((item): item is { type: "text"; text: string } => item.type === "text")
    if (texts.length === 1 && part.result.value.length === 1) return texts[0]!.text
  }
  return undefined
}

function replaceToolResultText(part: ToolResultPart, nextText: string): ToolResultPart {
  if (part.result.type === "text") {
    return { ...part, result: { type: "text", value: nextText } }
  }
  if (part.result.type === "content" && part.result.value.length === 1 && part.result.value[0]?.type === "text") {
    return { ...part, result: { type: "content", value: [{ type: "text", text: nextText }] } }
  }
  return part
}

export function pruneModelMessages<T extends Message>(
  messages: readonly T[],
  options?: SmartPruneOptions,
): { readonly messages: readonly T[]; readonly stats: SmartPruneStats } {
  const keepRecentSteps = Math.max(0, options?.keepRecentSteps ?? DEFAULT_KEEP_RECENT_STEPS)
  const thresholdChars = Math.max(200, options?.thresholdChars ?? DEFAULT_PRUNE_THRESHOLD_CHARS)
  const workspaceRoot = options?.workspaceRoot
  const pinnedList = options?.pinnedFiles ?? (workspaceRoot ? loadPinnedFiles(workspaceRoot) : [])
  const pinnedSet = new Set(
    pinnedList.map((p) => (workspaceRoot ? (normalizePinnedPath(workspaceRoot, p) ?? toPosixPath(p)) : toPosixPath(p))),
  )

  // Identify step indices by assistant messages; keep the last `keepRecentSteps` assistant steps (and all tool results after them) untouched.
  const assistantIndices: number[] = []
  const callMetaById = new Map<string, ToolCallMeta>()

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role === "assistant") {
      assistantIndices.push(i)
      for (const part of msg.content) {
        if (part.type === "tool-call") {
          callMetaById.set(part.id, extractToolCallMeta(part.name, part.input, workspaceRoot))
        }
      }
    }
  }

  const protectedStartIndex =
    assistantIndices.length <= keepRecentSteps ? 0 : assistantIndices[assistantIndices.length - keepRecentSteps]!

  // Track the latest message index where each file path was read, to detect superseded duplicate reads.
  const latestReadIndexByPath = new Map<string, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== "tool" && msg.role !== "assistant") continue
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      const meta = callMetaById.get(part.id) ?? { name: part.name }
      if ((meta.name === "read" || meta.name === "read_file") && meta.filePath) {
        latestReadIndexByPath.set(meta.filePath, i)
      }
    }
  }

  let prunedCount = 0
  let deduplicatedReads = 0
  let preservedPinned = 0
  let charsBefore = 0
  let charsAfter = 0

  const prunePart = (part: ToolResultPart, msgIndex: number): ToolResultPart => {
    const text = getToolResultText(part)
    if (text === undefined) return part
    charsBefore += text.length
    if (msgIndex >= protectedStartIndex) {
      charsAfter += text.length
      return part
    }

    const meta = callMetaById.get(part.id) ?? { name: part.name }
    const isPinned = isPinnedMatch(meta.filePath, pinnedSet)

    // Duplicate earlier read of the same file (only collapse if a newer read exists and it isn't pinned)
    if (
      (meta.name === "read" || meta.name === "read_file") &&
      meta.filePath &&
      latestReadIndexByPath.get(meta.filePath)! > msgIndex &&
      text.length > 400
    ) {
      if (isPinned) {
        preservedPinned++
        charsAfter += text.length
        return part
      }
      const stub = `[Pruned duplicate read · path=${meta.filePath} · ${text.length} chars — superseded by a newer read later in the conversation.]`
      deduplicatedReads++
      prunedCount++
      charsAfter += stub.length
      return replaceToolResultText(part, stub)
    }

    if (text.length <= thresholdChars) {
      charsAfter += text.length
      return part
    }

    if (isPinned) {
      preservedPinned++
      charsAfter += text.length
      return part
    }

    const compressed = compressToolOutputText(text, meta, thresholdChars)
    prunedCount++
    charsAfter += compressed.length
    return replaceToolResultText(part, compressed)
  }

  const nextMessages = messages.map((msg, msgIndex): T => {
    if (msgIndex >= protectedStartIndex) {
      // Still measure chars for stats without mutating.
      if (msg.role === "tool" || msg.role === "assistant") {
        for (const part of msg.content) {
          if (part.type === "tool-result") {
            const text = getToolResultText(part)
            if (text !== undefined) {
              charsBefore += text.length
              charsAfter += text.length
            }
          }
        }
      }
      return msg
    }

    if (msg.role === "tool") {
      let changed = false
      const content = msg.content.map((part) => {
        const next = prunePart(part, msgIndex)
        if (next !== part) changed = true
        return next
      })
      return changed ? (new ToolMessage({ ...msg, content }) as unknown as T) : msg
    }

    if (msg.role === "assistant") {
      let changed = false
      const content = msg.content.map((part) => {
        if (part.type !== "tool-result") return part
        const next = prunePart(part, msgIndex)
        if (next !== part) changed = true
        return next
      })
      return changed ? (new AssistantMessage({ ...msg, content }) as unknown as T) : msg
    }

    return msg
  })

  return {
    messages: nextMessages,
    stats: {
      prunedCount,
      deduplicatedReads,
      preservedPinned,
      charsBefore,
      charsAfter,
    },
  }
}

export function isReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOL_NAMES.has(toolName.toLowerCase())
}

/**
 * Executes a batch of tool calls where safe read-only calls (`read`, `grep`, `glob`, `list`)
 * run concurrently via `Promise.all`, while mutating/shell calls preserve sequential ordering.
 */
export async function executeToolCallsWithReadOnlyBatching<TCall extends { readonly name: string }, TResult>(
  calls: readonly TCall[],
  executor: (call: TCall) => Promise<TResult>,
): Promise<TResult[]> {
  const results: TResult[] = new Array(calls.length)
  let index = 0
  while (index < calls.length) {
    if (isReadOnlyTool(calls[index]!.name)) {
      const start = index
      while (index < calls.length && isReadOnlyTool(calls[index]!.name)) index++
      const batch = calls.slice(start, index)
      const batchResults = await Promise.all(batch.map((call) => executor(call)))
      for (let offset = 0; offset < batchResults.length; offset++) {
        results[start + offset] = batchResults[offset]!
      }
    } else {
      results[index] = await executor(calls[index]!)
      index++
    }
  }
  return results
}
