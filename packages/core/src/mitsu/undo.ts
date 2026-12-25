import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { createTwoFilesPatch } from "diff"

export const MAX_UNDO_CHECKPOINTS = 30
export const MAX_UNDO_STORAGE_BYTES = 50 * 1024 * 1024 // 50 MB
export const MAX_UNDO_FILE_BYTES = 5 * 1024 * 1024 // 5 MB

export type UndoFileOp = "created" | "modified" | "deleted"

export interface UndoFileEntry {
  readonly path: string // workspace-relative posix path
  readonly op: UndoFileOp
  readonly beforeHash: string | null
  readonly afterHash: string | null
  readonly beforeBlobRef: string | null
  readonly afterBlobRef: string | null
  readonly skippedLarge?: boolean
}

export interface UndoCheckpoint {
  readonly id: string
  readonly seq: number
  readonly timestamp: string
  readonly source: string
  readonly files: readonly UndoFileEntry[]
}

export interface UndoIndex {
  readonly nextSeq: number
  readonly undoStack: readonly UndoCheckpoint[]
  readonly redoStack: readonly UndoCheckpoint[]
}

export interface UndoOperationResult {
  readonly ok: boolean
  readonly conflict?: boolean
  readonly conflicts?: readonly string[]
  readonly checkpointIds?: readonly string[]
  readonly filesRestored?: readonly string[]
  readonly skippedLarge?: readonly string[]
  readonly message: string
}

const BINARY_MEDIA_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".tiff",
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".mp3", ".wav", ".ogg", ".flac",
  ".zip", ".tar", ".gz", ".7z", ".rar", ".pdf", ".woff", ".woff2", ".ttf", ".otf",
])

interface ActiveTransaction {
  readonly workspaceRoot: string
  readonly source: string
  readonly explicit: boolean
  readonly entries: Map<string, {
    op: UndoFileOp
    beforeHash: string | null
    beforeBlobRef: string | null
    afterHash: string | null
    afterBlobRef: string | null
    skippedLarge?: boolean
  }>
}

const activeTxByRoot = new Map<string, ActiveTransaction>()
const recentWriteGuard = new Set<string>()

function toPosixRel(workspaceRoot: string, filePath: string): string {
  const rel = path.isAbsolute(filePath) ? path.relative(workspaceRoot, filePath) : filePath
  return rel.split(path.sep).join("/").replace(/^\.\//, "")
}

export function snapshotsDir(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsu", "snapshots")
}

export function blobsDir(workspaceRoot: string): string {
  return path.join(snapshotsDir(workspaceRoot), "blobs")
}

export function indexPath(workspaceRoot: string): string {
  return path.join(snapshotsDir(workspaceRoot), "index.json")
}

export function ensureGitExcludeEntries(workspaceRoot: string, entries: readonly string[]): void {
  const excludePath = path.join(path.resolve(workspaceRoot), ".git", "info", "exclude")
  try {
    if (!fs.existsSync(path.dirname(excludePath))) return
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : ""
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()))
    const missing = entries.filter((e) => !lines.has(e))
    if (missing.length === 0) return
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""
    fs.appendFileSync(excludePath, `${prefix}${missing.join("\n")}\n`, "utf8")
  } catch {
    // non-git or read-only
  }
}

function sha256(bytes: Uint8Array | Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex")
}

function isBinaryOrLarge(filePath: string, bytes?: Buffer): boolean {
  const ext = path.extname(filePath).toLowerCase()
  if (BINARY_MEDIA_EXTS.has(ext)) return true
  if (bytes && bytes.byteLength > MAX_UNDO_FILE_BYTES) return true
  return false
}

function storeBlob(workspaceRoot: string, bytes: Buffer): string {
  const hash = sha256(bytes)
  const dir = blobsDir(workspaceRoot)
  fs.mkdirSync(dir, { recursive: true })
  const blobPath = path.join(dir, hash)
  if (!fs.existsSync(blobPath)) {
    fs.writeFileSync(blobPath, bytes)
  }
  return hash
}

function readBlob(workspaceRoot: string, blobRef: string | null): Buffer | null {
  if (!blobRef) return null
  const blobPath = path.join(blobsDir(workspaceRoot), blobRef)
  if (!fs.existsSync(blobPath)) return null
  return fs.readFileSync(blobPath)
}

export function loadUndoIndex(workspaceRoot: string): UndoIndex {
  const file = indexPath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return { nextSeq: 1, undoStack: [], redoStack: [] }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UndoIndex>
    return {
      nextSeq: typeof parsed.nextSeq === "number" && parsed.nextSeq > 0 ? parsed.nextSeq : 1,
      undoStack: Array.isArray(parsed.undoStack) ? parsed.undoStack : [],
      redoStack: Array.isArray(parsed.redoStack) ? parsed.redoStack : [],
    }
  } catch {
    return { nextSeq: 1, undoStack: [], redoStack: [] }
  }
}

function gcUnreferencedBlobs(workspaceRoot: string, index: UndoIndex): void {
  const dir = blobsDir(workspaceRoot)
  if (!fs.existsSync(dir)) return
  const referenced = new Set<string>()
  for (const cp of [...index.undoStack, ...index.redoStack]) {
    for (const f of cp.files) {
      if (f.beforeBlobRef) referenced.add(f.beforeBlobRef)
      if (f.afterBlobRef) referenced.add(f.afterBlobRef)
    }
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!referenced.has(name)) {
        fs.rmSync(path.join(dir, name), { force: true })
      }
    }
  } catch {
    // ignore GC errors
  }
}

function measureBlobsSize(workspaceRoot: string): number {
  const dir = blobsDir(workspaceRoot)
  if (!fs.existsSync(dir)) return 0
  let total = 0
  try {
    for (const name of fs.readdirSync(dir)) {
      const st = fs.statSync(path.join(dir, name))
      if (st.isFile()) total += st.size
    }
  } catch {
    // ignore
  }
  return total
}

function saveUndoIndex(workspaceRoot: string, index: UndoIndex): UndoIndex {
  ensureGitExcludeEntries(workspaceRoot, [".mitsu/snapshots/"])
  let undoStack = [...index.undoStack]
  let redoStack = [...index.redoStack]

  // Enforce checkpoint count limit (30)
  if (undoStack.length > MAX_UNDO_CHECKPOINTS) {
    undoStack = undoStack.slice(undoStack.length - MAX_UNDO_CHECKPOINTS)
  }
  if (redoStack.length > MAX_UNDO_CHECKPOINTS) {
    redoStack = redoStack.slice(redoStack.length - MAX_UNDO_CHECKPOINTS)
  }

  let next: UndoIndex = { nextSeq: index.nextSeq, undoStack, redoStack }
  gcUnreferencedBlobs(workspaceRoot, next)

  // Enforce 50 MB total storage cap by pruning oldest checkpoints first
  while (undoStack.length > 1 && measureBlobsSize(workspaceRoot) > MAX_UNDO_STORAGE_BYTES) {
    undoStack.shift()
    next = { nextSeq: index.nextSeq, undoStack, redoStack }
    gcUnreferencedBlobs(workspaceRoot, next)
  }

  const dir = snapshotsDir(workspaceRoot)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(indexPath(workspaceRoot), `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}

export function beginUndoTransaction(workspaceRoot: string, source: string): void {
  const root = path.resolve(workspaceRoot)
  activeTxByRoot.set(root, {
    workspaceRoot: root,
    source: source.replace(/\s+/g, " ").trim().slice(0, 80) || "file-edit",
    explicit: true,
    entries: new Map(),
  })
}

function shouldSkipPath(workspaceRoot: string, absPath: string): boolean {
  const rel = toPosixRel(workspaceRoot, absPath)
  if (!rel || rel.startsWith("..") || rel.startsWith(".mitsu/") || rel.startsWith(".git/") || rel.startsWith(".mitsucode/")) {
    return true
  }
  return false
}

export function captureBeforeFileMutation(workspaceRoot: string, targetFile: string): void {
  const root = path.resolve(workspaceRoot)
  const abs = path.isAbsolute(targetFile) ? path.resolve(targetFile) : path.resolve(root, targetFile)
  if (recentWriteGuard.has(abs) || shouldSkipPath(root, abs)) return
  const rel = toPosixRel(root, abs)

  let tx = activeTxByRoot.get(root)
  if (!tx) {
    tx = { workspaceRoot: root, source: `edit ${rel}`.slice(0, 80), explicit: false, entries: new Map() }
    activeTxByRoot.set(root, tx)
  }
  if (tx.entries.has(rel)) return // keep original pre-mutation state for this turn

  if (!fs.existsSync(abs)) {
    tx.entries.set(rel, { op: "created", beforeHash: null, beforeBlobRef: null, afterHash: null, afterBlobRef: null })
    return
  }

  const st = fs.statSync(abs)
  if (!st.isFile()) return
  if (st.size > MAX_UNDO_FILE_BYTES || isBinaryOrLarge(abs)) {
    tx.entries.set(rel, {
      op: "modified",
      beforeHash: null,
      beforeBlobRef: null,
      afterHash: null,
      afterBlobRef: null,
      skippedLarge: true,
    })
    return
  }

  const bytes = fs.readFileSync(abs)
  const hash = storeBlob(root, bytes)
  tx.entries.set(rel, {
    op: "modified",
    beforeHash: hash,
    beforeBlobRef: hash,
    afterHash: null,
    afterBlobRef: null,
  })
}

export function captureAfterFileMutation(workspaceRoot: string, targetFile: string, autoCommitIfStandalone = false): UndoCheckpoint | null {
  const root = path.resolve(workspaceRoot)
  const abs = path.isAbsolute(targetFile) ? path.resolve(targetFile) : path.resolve(root, targetFile)
  if (recentWriteGuard.has(abs) || shouldSkipPath(root, abs)) return null
  const rel = toPosixRel(root, abs)
  const tx = activeTxByRoot.get(root)
  if (!tx) return null
  const entry = tx.entries.get(rel)
  if (!entry) return null

  if (!fs.existsSync(abs)) {
    if (entry.op === "modified") entry.op = "deleted"
    entry.afterHash = null
    entry.afterBlobRef = null
  } else if (!entry.skippedLarge) {
    const st = fs.statSync(abs)
    if (st.size > MAX_UNDO_FILE_BYTES || isBinaryOrLarge(abs)) {
      entry.skippedLarge = true
    } else {
      const bytes = fs.readFileSync(abs)
      const hash = storeBlob(root, bytes)
      entry.afterHash = hash
      entry.afterBlobRef = hash
    }
  }

  if (autoCommitIfStandalone && !tx.explicit) {
    return commitUndoTransaction(root)
  }
  return null
}

export function commitUndoTransaction(workspaceRoot: string): UndoCheckpoint | null {
  const root = path.resolve(workspaceRoot)
  const tx = activeTxByRoot.get(root)
  activeTxByRoot.delete(root)
  if (!tx || tx.entries.size === 0) return null

  const files: UndoFileEntry[] = []
  for (const [rel, e] of tx.entries) {
    if (!e.skippedLarge && e.beforeHash === e.afterHash && e.op === "modified") continue
    files.push({
      path: rel,
      op: e.op,
      beforeHash: e.beforeHash,
      afterHash: e.afterHash,
      beforeBlobRef: e.beforeBlobRef,
      afterBlobRef: e.afterBlobRef,
      ...(e.skippedLarge ? { skippedLarge: true } : {}),
    })
  }
  if (files.length === 0) return null

  const idx = loadUndoIndex(root)
  const seq = idx.nextSeq
  const shortHash = crypto.randomBytes(3).toString("hex")
  const checkpoint: UndoCheckpoint = {
    id: `${seq}-${shortHash}`,
    seq,
    timestamp: new Date().toISOString(),
    source: tx.source,
    files,
  }
  // New mutation clears redoStack
  saveUndoIndex(root, {
    nextSeq: seq + 1,
    undoStack: [...idx.undoStack, checkpoint],
    redoStack: [],
  })
  return checkpoint
}

function currentDiskHash(absPath: string): string | null {
  if (!fs.existsSync(absPath)) return null
  try {
    const st = fs.statSync(absPath)
    if (!st.isFile() || st.size > MAX_UNDO_FILE_BYTES) return null
    return sha256(fs.readFileSync(absPath))
  } catch {
    return null
  }
}

function applyFileState(workspaceRoot: string, relPath: string, blobRef: string | null): void {
  const abs = path.resolve(workspaceRoot, relPath)
  recentWriteGuard.add(abs)
  try {
    if (blobRef === null) {
      if (fs.existsSync(abs)) fs.rmSync(abs, { force: true })
      return
    }
    const bytes = readBlob(workspaceRoot, blobRef)
    if (bytes === null) return
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, bytes)
  } finally {
    recentWriteGuard.delete(abs)
  }
}

export function undoLast(
  workspaceRoot: string,
  count = 1,
  options?: { readonly force?: boolean },
): UndoOperationResult {
  const root = path.resolve(workspaceRoot)
  const idx = loadUndoIndex(root)
  if (idx.undoStack.length === 0) {
    return { ok: false, message: "Nothing to undo (no shadow snapshots recorded yet)." }
  }
  const steps = Math.max(1, Math.min(count, idx.undoStack.length))
  const toUndo = idx.undoStack.slice(idx.undoStack.length - steps).reverse()

  // Pre-flight manual-edit conflict detection
  if (!options?.force) {
    const conflicts: string[] = []
    const checked = new Set<string>()
    for (const cp of toUndo) {
      for (const f of cp.files) {
        if (checked.has(f.path) || f.skippedLarge) continue
        checked.add(f.path)
        const diskHash = currentDiskHash(path.resolve(root, f.path))
        if (diskHash !== f.afterHash) {
          conflicts.push(f.path)
        }
      }
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        conflict: true,
        conflicts,
        message: `Manual edits detected in ${conflicts.join(", ")} since the agent's last change. Run \`/undo --force\` to overwrite or \`/undo diff\` to inspect.`,
      }
    }
  }

  const restored: string[] = []
  const skippedLarge: string[] = []
  const newRedo: UndoCheckpoint[] = [...idx.redoStack]

  for (const cp of toUndo) {
    const redoFiles: UndoFileEntry[] = []
    for (const f of cp.files) {
      if (f.skippedLarge) {
        skippedLarge.push(f.path)
        continue
      }
      const abs = path.resolve(root, f.path)
      const liveBytes = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : null
      const liveBlob = liveBytes && !isBinaryOrLarge(abs, liveBytes) ? storeBlob(root, liveBytes) : null
      applyFileState(root, f.path, f.beforeBlobRef)
      restored.push(f.path)
      redoFiles.push({
        ...f,
        afterHash: liveBlob ?? f.afterHash,
        afterBlobRef: liveBlob ?? f.afterBlobRef,
      })
    }
    newRedo.push({ ...cp, files: redoFiles })
  }

  saveUndoIndex(root, {
    nextSeq: idx.nextSeq,
    undoStack: idx.undoStack.slice(0, idx.undoStack.length - steps),
    redoStack: newRedo,
  })

  const uniqueFiles = [...new Set(restored)]
  return {
    ok: true,
    checkpointIds: toUndo.map((c) => c.id),
    filesRestored: uniqueFiles,
    skippedLarge,
    message:
      `Undid ${steps} checkpoint(s) (${toUndo.map((c) => `#${c.id}`).join(", ")}), restored ${uniqueFiles.length} file(s): ${uniqueFiles.join(", ")}.` +
      (skippedLarge.length > 0 ? ` Skipped large/binary: ${skippedLarge.join(", ")}.` : ""),
  }
}

export function undoSingleFile(
  workspaceRoot: string,
  filePath: string,
  options?: { readonly force?: boolean },
): UndoOperationResult {
  const root = path.resolve(workspaceRoot)
  const rel = toPosixRel(root, filePath)
  const idx = loadUndoIndex(root)
  for (let i = idx.undoStack.length - 1; i >= 0; i--) {
    const cp = idx.undoStack[i]!
    const entry = cp.files.find((f) => f.path === rel)
    if (!entry) continue
    if (entry.skippedLarge) {
      return { ok: false, skippedLarge: [rel], message: `File ${rel} was skipped (> 5 MB or binary media) and cannot be restored from shadow snapshot.` }
    }
    const abs = path.resolve(root, rel)
    if (!options?.force) {
      const diskHash = currentDiskHash(abs)
      if (diskHash !== entry.afterHash) {
        return {
          ok: false,
          conflict: true,
          conflicts: [rel],
          message: `Manual edits detected in ${rel}. Run \`/undo file ${rel} --force\` or \`/undo diff\`.`,
        }
      }
    }
    const liveBytes = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs) : null
    const liveBlob = liveBytes && !isBinaryOrLarge(abs, liveBytes) ? storeBlob(root, liveBytes) : null
    applyFileState(root, rel, entry.beforeBlobRef)
    const redoCp: UndoCheckpoint = {
      id: `${idx.nextSeq}-file`,
      seq: idx.nextSeq,
      timestamp: new Date().toISOString(),
      source: `undo file ${rel}`.slice(0, 80),
      files: [{ ...entry, afterHash: liveBlob ?? entry.afterHash, afterBlobRef: liveBlob ?? entry.afterBlobRef }],
    }
    saveUndoIndex(root, {
      nextSeq: idx.nextSeq + 1,
      undoStack: idx.undoStack,
      redoStack: [...idx.redoStack, redoCp],
    })
    return {
      ok: true,
      checkpointIds: [cp.id],
      filesRestored: [rel],
      message: `Restored ${rel} to state before checkpoint #${cp.id} (${cp.source}).`,
    }
  }
  return { ok: false, message: `No shadow snapshot found for file '${rel}'.` }
}

export function redoLast(workspaceRoot: string, options?: { readonly force?: boolean }): UndoOperationResult {
  const root = path.resolve(workspaceRoot)
  const idx = loadUndoIndex(root)
  if (idx.redoStack.length === 0) {
    return { ok: false, message: "Nothing to redo." }
  }
  const cp = idx.redoStack[idx.redoStack.length - 1]!

  if (!options?.force) {
    const conflicts: string[] = []
    for (const f of cp.files) {
      if (f.skippedLarge) continue
      const diskHash = currentDiskHash(path.resolve(root, f.path))
      if (diskHash !== f.beforeHash) conflicts.push(f.path)
    }
    if (conflicts.length > 0) {
      return {
        ok: false,
        conflict: true,
        conflicts,
        message: `Manual edits detected in ${conflicts.join(", ")} since undo. Run \`/redo --force\` to re-apply.`,
      }
    }
  }

  const restored: string[] = []
  for (const f of cp.files) {
    if (f.skippedLarge) continue
    applyFileState(root, f.path, f.afterBlobRef)
    restored.push(f.path)
  }

  saveUndoIndex(root, {
    nextSeq: idx.nextSeq,
    undoStack: [...idx.undoStack, cp],
    redoStack: idx.redoStack.slice(0, idx.redoStack.length - 1),
  })

  return {
    ok: true,
    checkpointIds: [cp.id],
    filesRestored: restored,
    message: `Redid checkpoint #${cp.id} (${cp.source}): re-applied ${restored.length} file(s).`,
  }
}

export function formatUndoList(workspaceRoot: string): string {
  const idx = loadUndoIndex(workspaceRoot)
  if (idx.undoStack.length === 0) {
    return "No shadow snapshots recorded yet."
  }
  const lines = [
    `Shadow Snapshots (${idx.undoStack.length} undo · ${idx.redoStack.length} redo):`,
    "#ID        | Time     | Operation                                | Files (+/~/-)",
    "-----------+----------+------------------------------------------+--------------",
  ]
  for (const cp of [...idx.undoStack].reverse().slice(0, 20)) {
    const created = cp.files.filter((f) => f.op === "created").length
    const modified = cp.files.filter((f) => f.op === "modified").length
    const deleted = cp.files.filter((f) => f.op === "deleted").length
    const time = cp.timestamp.slice(11, 19)
    const src = cp.source.length > 40 ? `${cp.source.slice(0, 37)}...` : cp.source.padEnd(40)
    lines.push(`${cp.id.padEnd(10)} | ${time} | ${src} | +${created}/~${modified}/-${deleted}`)
  }
  return lines.join("\n")
}

export function diffUndoCheckpoint(
  workspaceRoot: string,
  checkpointId?: string,
  options?: { readonly color?: boolean },
): string {
  const root = path.resolve(workspaceRoot)
  const idx = loadUndoIndex(root)
  if (idx.undoStack.length === 0) return "No shadow snapshots available for diff."
  const cp = checkpointId
    ? idx.undoStack.find((c) => c.id === checkpointId || String(c.seq) === checkpointId)
    : idx.undoStack[idx.undoStack.length - 1]
  if (!cp) return `Checkpoint '${checkpointId}' not found.`

  const diffs: string[] = [`Diff against checkpoint #${cp.id} (${cp.source}):`]
  for (const f of cp.files) {
    if (f.skippedLarge) {
      diffs.push(`--- ${f.path} (skipped: > 5MB or binary)`)
      continue
    }
    const before = readBlob(root, f.beforeBlobRef)?.toString("utf8") ?? ""
    const abs = path.resolve(root, f.path)
    const current = fs.existsSync(abs) && fs.statSync(abs).isFile() ? fs.readFileSync(abs, "utf8") : ""
    const patch = createTwoFilesPatch(`snapshot:${f.path}`, `disk:${f.path}`, before, current, "", "", { context: 2 })
    if (options?.color) {
      const colored = patch
        .split("\n")
        .map((line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) return `\x1b[32m${line}\x1b[0m`
          if (line.startsWith("-") && !line.startsWith("---")) return `\x1b[31m${line}\x1b[0m`
          if (line.startsWith("@@")) return `\x1b[36m${line}\x1b[0m`
          return line
        })
        .join("\n")
      diffs.push(colored)
    } else {
      diffs.push(patch)
    }
  }
  return diffs.join("\n")
}

export function clearUndoSnapshots(workspaceRoot: string): string {
  const dir = snapshotsDir(workspaceRoot)
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return "Cleared all shadow snapshots in .mitsu/snapshots/."
}

export function getUndoStorageStats(workspaceRoot: string): {
  readonly undoCount: number
  readonly redoCount: number
  readonly totalBytes: number
} {
  const idx = loadUndoIndex(workspaceRoot)
  return {
    undoCount: idx.undoStack.length,
    redoCount: idx.redoStack.length,
    totalBytes: measureBlobsSize(workspaceRoot),
  }
}
