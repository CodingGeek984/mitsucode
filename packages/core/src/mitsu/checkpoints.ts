import crypto from "crypto"
import fs from "fs"
import path from "path"
import { toPosixPath } from "./scanner.js"

export const MAX_CHECKPOINTS = 25

export interface CheckpointFileEntry {
  readonly path: string
  readonly existedBefore: boolean
  readonly snapshotFile?: string
}

export interface CheckpointRecord {
  readonly id: string
  readonly timestamp: string
  readonly mode: string
  readonly promptSummary: string
  readonly files: CheckpointFileEntry[]
}

const activeTurnCheckpoint = new Map<string, string>()
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

export function subscribeCheckpoints(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function checkpointsDir(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "checkpoints")
}

export function checkpointsIndexPath(workspaceRoot: string): string {
  return path.join(checkpointsDir(workspaceRoot), "index.json")
}

export function loadCheckpoints(workspaceRoot: string): CheckpointRecord[] {
  const file = checkpointsIndexPath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return []
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    if (!Array.isArray(parsed)) return []
    return (parsed as CheckpointRecord[]).sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  } catch {
    return []
  }
}

function saveCheckpoints(workspaceRoot: string, records: readonly CheckpointRecord[]): CheckpointRecord[] {
  const dir = checkpointsDir(workspaceRoot)
  fs.mkdirSync(dir, { recursive: true })
  const sorted = [...records].sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  fs.writeFileSync(checkpointsIndexPath(workspaceRoot), `${JSON.stringify(sorted, null, 2)}\n`, "utf8")
  notify()
  return sorted
}

function rotateCheckpoints(
  workspaceRoot: string,
  records: CheckpointRecord[],
  max = MAX_CHECKPOINTS,
  preserveId?: string,
): CheckpointRecord[] {
  const sorted = [...records].sort((a, b) => b.timestamp.localeCompare(a.timestamp))
  if (sorted.length <= max) return sorted
  const keep = sorted.slice(0, max)
  const drop = sorted.slice(max)
  if (preserveId && !keep.some((item) => item.id === preserveId)) {
    const idx = drop.findIndex((item) => item.id === preserveId)
    if (idx !== -1) {
      const preserved = drop.splice(idx, 1)[0]!
      keep.push(preserved)
    }
  }
  for (const item of drop) {
    try {
      fs.rmSync(path.join(checkpointsDir(workspaceRoot), item.id), { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors for already-removed snapshot dirs.
    }
  }
  return keep
}

function createCheckpointId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("")
  const rand = crypto.randomBytes(3).toString("hex")
  return `cp-${stamp}-${rand}`
}

function snapshotFileName(relPath: string, index: number): string {
  const hash = crypto.createHash("sha256").update(relPath).digest("hex").slice(0, 10)
  const base = path.basename(relPath).replace(/[^a-zA-Z0-9._-]/g, "_")
  return `${String(index).padStart(3, "0")}-${hash}-${base}`
}

function normalizeRelPath(workspaceRoot: string, filePath: string): string | undefined {
  const root = path.resolve(workspaceRoot)
  const abs = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(root, filePath)
  const rel = toPosixPath(path.relative(root, abs))
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined
  if (rel === ".mitsucode" || rel.startsWith(".mitsucode/")) return undefined
  return rel
}

function captureFileIntoCheckpoint(workspaceRoot: string, record: CheckpointRecord, relPath: string): boolean {
  if (record.files.some((item) => item.path === relPath)) return false
  const root = path.resolve(workspaceRoot)
  const abs = path.resolve(root, relPath)
  const cpDir = path.join(checkpointsDir(root), record.id)
  fs.mkdirSync(cpDir, { recursive: true })

  if (fs.existsSync(abs)) {
    try {
      const stat = fs.statSync(abs)
      if (!stat.isFile()) return false
      const snapName = snapshotFileName(relPath, record.files.length)
      fs.copyFileSync(abs, path.join(cpDir, snapName))
      record.files.push({ path: relPath, existedBefore: true, snapshotFile: snapName })
      return true
    } catch {
      return false
    }
  }

  record.files.push({ path: relPath, existedBefore: false })
  return true
}

/**
 * Captures a file's pre-mutation state into the active turn's checkpoint (creating one on the first edit of the turn).
 */
export function recordFileBeforeMutation(
  workspaceRoot: string,
  filePath: string,
  options?: {
    readonly turnKey?: string
    readonly mode?: string
    readonly promptSummary?: string
    readonly maxCheckpoints?: number
  },
): CheckpointRecord | undefined {
  const rel = normalizeRelPath(workspaceRoot, filePath)
  if (!rel) return undefined

  const root = path.resolve(workspaceRoot)
  const turnKey = options?.turnKey ? `${root}::${options.turnKey}` : undefined
  const records = loadCheckpoints(root)

  let record: CheckpointRecord | undefined
  if (turnKey) {
    const existingId = activeTurnCheckpoint.get(turnKey)
    if (existingId) {
      record = records.find((item) => item.id === existingId)
    }
  }

  if (!record) {
    const now = new Date()
    record = {
      id: createCheckpointId(now),
      timestamp: now.toISOString(),
      mode: options?.mode ?? "Vibe-Build",
      promptSummary: (options?.promptSummary ?? "Agent file edit").trim().slice(0, 120),
      files: [],
    }
    records.unshift(record)
    if (turnKey) activeTurnCheckpoint.set(turnKey, record.id)
  }

  const captured = captureFileIntoCheckpoint(root, record, rel)
  if (!captured && record.files.length === 0) return undefined

  const rotated = rotateCheckpoints(root, records, options?.maxCheckpoints ?? MAX_CHECKPOINTS)
  saveCheckpoints(root, rotated)
  return record
}

/**
 * Creates a manual checkpoint for the given list of files (e.g. via `/checkpoint [label]`).
 */
export function createManualCheckpoint(
  workspaceRoot: string,
  label?: string,
  options?: {
    readonly files?: readonly string[]
    readonly mode?: string
    readonly maxCheckpoints?: number
    readonly preserveId?: string
  },
): CheckpointRecord {
  const root = path.resolve(workspaceRoot)
  const now = new Date()
  const record: CheckpointRecord = {
    id: createCheckpointId(now),
    timestamp: now.toISOString(),
    mode: options?.mode ?? "Vibe-Build",
    promptSummary: (label?.trim() || "Manual checkpoint").slice(0, 120),
    files: [],
  }
  fs.mkdirSync(path.join(checkpointsDir(root), record.id), { recursive: true })
  for (const file of options?.files ?? []) {
    const rel = normalizeRelPath(root, file)
    if (rel) captureFileIntoCheckpoint(root, record, rel)
  }
  const records = loadCheckpoints(root)
  records.unshift(record)
  const rotated = rotateCheckpoints(
    root,
    records,
    options?.maxCheckpoints ?? MAX_CHECKPOINTS,
    options?.preserveId,
  )
  saveCheckpoints(root, rotated)
  return record
}

/**
 * Safely restores a checkpoint after creating an automatic `[Pre-Rollback Backup]` checkpoint.
 */
export function restoreCheckpoint(
  workspaceRoot: string,
  checkpointId: string,
  options?: { readonly maxCheckpoints?: number },
): {
  readonly restored: CheckpointRecord
  readonly backup: CheckpointRecord
  readonly restoredFiles: string[]
  readonly deletedFiles: string[]
} {
  const root = path.resolve(workspaceRoot)
  const records = loadCheckpoints(root)
  const target = records.find((item) => item.id === checkpointId)
  if (!target) {
    throw new Error(`Checkpoint not found: ${checkpointId}`)
  }

  // 1. Create automatic Pre-Rollback Backup of current state for all files in target.
  // Preserve target.id during rotation so rolling back to the oldest checkpoint never deletes its snapshot first.
  const backup = createManualCheckpoint(root, `[Pre-Rollback Backup] before ${target.id}`, {
    files: target.files.map((item) => item.path),
    mode: target.mode,
    maxCheckpoints: options?.maxCheckpoints ?? MAX_CHECKPOINTS,
    preserveId: target.id,
  })

  // 2. Apply rollback: restore existedBefore files, delete newly created files.
  const restoredFiles: string[] = []
  const deletedFiles: string[] = []
  const cpDir = path.join(checkpointsDir(root), target.id)

  for (const entry of target.files) {
    const abs = path.resolve(root, entry.path)
    if (entry.existedBefore && entry.snapshotFile) {
      const snapPath = path.join(cpDir, entry.snapshotFile)
      if (fs.existsSync(snapPath)) {
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.copyFileSync(snapPath, abs)
        restoredFiles.push(entry.path)
      }
    } else if (!entry.existedBefore) {
      if (fs.existsSync(abs)) {
        fs.rmSync(abs, { force: true })
        deletedFiles.push(entry.path)
      }
    }
  }

  notify()
  return { restored: target, backup, restoredFiles, deletedFiles }
}

export function deleteCheckpoint(workspaceRoot: string, checkpointId: string): CheckpointRecord[] {
  const root = path.resolve(workspaceRoot)
  const records = loadCheckpoints(root)
  const next = records.filter((item) => item.id !== checkpointId)
  try {
    fs.rmSync(path.join(checkpointsDir(root), checkpointId), { recursive: true, force: true })
  } catch {
    // Ignore cleanup errors.
  }
  return saveCheckpoints(root, next)
}

/**
 * Produces a compact line diff comparing the checkpoint snapshot against the current file on disk.
 */
export function computeCheckpointFileDiff(
  workspaceRoot: string,
  checkpointId: string,
  entry: CheckpointFileEntry,
  maxLines = 24,
): string[] {
  const root = path.resolve(workspaceRoot)
  const abs = path.resolve(root, entry.path)
  const snapPath = entry.snapshotFile ? path.join(checkpointsDir(root), checkpointId, entry.snapshotFile) : undefined

  const beforeText = entry.existedBefore && snapPath && fs.existsSync(snapPath) ? fs.readFileSync(snapPath, "utf8") : ""
  const afterText = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : ""

  if (!entry.existedBefore) {
    const lines = afterText ? afterText.split(/\r?\n/) : []
    if (lines.length === 0) return ["(created empty file — will be deleted on rollback)"]
    return [
      `--- /dev/null`,
      `+++ ${entry.path} (will be deleted on rollback)`,
      ...lines.slice(0, maxLines).map((line) => `+ ${line}`),
      ...(lines.length > maxLines ? [`... (+${lines.length - maxLines} more lines)`] : []),
    ]
  }

  if (beforeText === afterText) {
    return ["(no difference from snapshot)"]
  }

  const beforeLines = beforeText.split(/\r?\n/)
  const afterLines = afterText.split(/\r?\n/)
  const diff: string[] = [`--- snapshot:${entry.path}`, `+++ current:${entry.path}`]
  const limit = Math.max(beforeLines.length, afterLines.length)
  for (let i = 0; i < limit && diff.length < maxLines + 2; i++) {
    const b = beforeLines[i]
    const a = afterLines[i]
    if (b === a) continue
    if (b !== undefined) diff.push(`- L${i + 1}: ${b}`)
    if (a !== undefined && diff.length < maxLines + 2) diff.push(`+ L${i + 1}: ${a}`)
  }
  if (diff.length >= maxLines + 2) diff.push("... (diff truncated)")
  return diff
}
