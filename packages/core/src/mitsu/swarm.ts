import { execFileSync } from "child_process"
import fs from "fs"
import path from "path"
import { scanFiles, type Finding } from "./scanner.js"
import { runVerification, type VerifyRunResult } from "./verify.js"

export type SwarmMode = "split" | "race"
export type SwarmWorkerStatus = "pending" | "running" | "verified" | "failed" | "merged"

export interface SwarmWorkerRecord {
  readonly id: string
  readonly label: string
  readonly mode: SwarmMode
  readonly branch: string
  readonly worktreePath: string
  readonly prompt: string
  status: SwarmWorkerStatus
  changedFiles: string[]
  verifyOk: boolean | null
  verifySummary: string
  scanFindings: number
  scanSummary: string
}

export interface SwarmSessionState {
  readonly repoRoot: string
  readonly baseBranch: string
  readonly mode: SwarmMode
  readonly task: string
  readonly workers: SwarmWorkerRecord[]
}

export const SWARM_WORKTREE_REL_DIR = ".mitsu/worktrees"
export const MAX_SPLIT_WORKERS = 3
export const RACE_WORKERS = 2

const sessionsByRepo = new Map<string, SwarmSessionState>()

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

export function isGitRepository(dir: string): { ok: boolean; repoRoot?: string; hint?: string } {
  try {
    const root = runGit(path.resolve(dir), ["rev-parse", "--show-toplevel"])
    return { ok: true, repoRoot: root }
  } catch {
    return {
      ok: false,
      hint: "Not a git repository. Initialize one first with `git init && git add . && git commit -m 'init'` before running /swarm.",
    }
  }
}

export function ensureWorktreeExclude(repoRoot: string): void {
  const excludePath = path.join(repoRoot, ".git", "info", "exclude")
  try {
    fs.mkdirSync(path.dirname(excludePath), { recursive: true })
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf8") : ""
    const entry = `${SWARM_WORKTREE_REL_DIR}/`
    if (!existing.split(/\r?\n/).some((line) => line.trim() === entry)) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : ""
      fs.appendFileSync(excludePath, `${prefix}# MitsuCode /swarm isolated worktrees\n${entry}\n`, "utf8")
    }
  } catch {
    // non-fatal
  }
}

export function parseSwarmSubtasks(task: string, mode: SwarmMode): Array<{ id: string; label: string; prompt: string }> {
  const clean = task.trim()
  if (mode === "race") {
    return [
      {
        id: "race-a",
        label: "variant-a (minimal)",
        prompt: `[SWARM RACE — VARIANT A (Minimal/Surgical)]\nSolve the task with the smallest, cleanest diff.\nTask: ${clean}`,
      },
      {
        id: "race-b",
        label: "variant-b (robust)",
        prompt: `[SWARM RACE — VARIANT B (Modular/Defensive)]\nSolve the task with strong typing, edge-case handling, and tests.\nTask: ${clean}`,
      },
    ]
  }

  // Split mode: check if user gave explicit ';' or '|' separated subtasks
  const explicitParts = clean
    .split(/[;|]/)
    .map((p) => p.trim())
    .filter(Boolean)

  if (explicitParts.length >= 2) {
    return explicitParts.slice(0, MAX_SPLIT_WORKERS).map((part, idx) => ({
      id: `split-${idx + 1}`,
      label: part.slice(0, 24),
      prompt: `[SWARM SPLIT — WORKER ${idx + 1}]\nFocus strictly on this slice of the task:\n${part}`,
    }))
  }

  // Default 3-way split: backend/core, frontend/ui, tests
  const defaultSlices = [
    { id: "split-core", label: "core/backend", focus: "core logic, types, and backend/API changes" },
    { id: "split-ui", label: "ui/cli", focus: "UI/CLI wiring and user-facing integration" },
    { id: "split-tests", label: "tests", focus: "unit/integration tests and verification coverage" },
  ]
  return defaultSlices.slice(0, MAX_SPLIT_WORKERS).map((s) => ({
    id: s.id,
    label: s.label,
    prompt: `[SWARM SPLIT — ${s.label.toUpperCase()}]\nFocus strictly on ${s.focus} for:\n${clean}`,
  }))
}

export function createSwarmWorktrees(
  dir: string,
  task: string,
  options: { readonly mode?: SwarmMode; readonly runId?: string } = {},
): SwarmSessionState {
  const gitCheck = isGitRepository(dir)
  if (!gitCheck.ok || !gitCheck.repoRoot) {
    throw new Error(gitCheck.hint ?? "Not a git repository.")
  }
  const repoRoot = gitCheck.repoRoot
  ensureWorktreeExclude(repoRoot)

  const mode: SwarmMode = options.mode ?? "split"
  const baseBranch = runGit(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"])
  const runSuffix = (options.runId ?? Date.now().toString(36)).replace(/[^a-zA-Z0-9_-]/g, "")
  const slices = parseSwarmSubtasks(task, mode)

  const worktreesRoot = path.join(repoRoot, SWARM_WORKTREE_REL_DIR)
  fs.mkdirSync(worktreesRoot, { recursive: true })

  const workers: SwarmWorkerRecord[] = []
  for (const slice of slices) {
    const id = `${slice.id}-${runSuffix}`
    const branch = `mitsu/swarm-${id}`
    const worktreePath = path.join(worktreesRoot, id)
    runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"])
    workers.push({
      id,
      label: slice.label,
      mode,
      branch,
      worktreePath,
      prompt: slice.prompt,
      status: "running",
      changedFiles: [],
      verifyOk: null,
      verifySummary: "pending",
      scanFindings: 0,
      scanSummary: "pending",
    })
  }

  const session: SwarmSessionState = {
    repoRoot,
    baseBranch,
    mode,
    task: task.trim(),
    workers,
  }
  sessionsByRepo.set(repoRoot, session)
  return session
}

export function listWorktreeChangedFiles(worktreePath: string): string[] {
  const out = runGit(worktreePath, ["status", "--porcelain"])
  if (!out) return []
  return out
    .split(/\r?\n/)
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
}

export async function evaluateSwarmWorker(
  worker: SwarmWorkerRecord,
  options: { readonly skipVerify?: boolean } = {},
): Promise<SwarmWorkerRecord> {
  const changed = listWorktreeChangedFiles(worker.worktreePath)
  worker.changedFiles = changed

  // Local /scan on changed files (0 tokens)
  const absFiles = changed
    .map((rel) => path.join(worker.worktreePath, rel))
    .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile())

  let findings: readonly Finding[] = []
  if (absFiles.length > 0) {
    findings = scanFiles(worker.worktreePath, absFiles)
  }
  worker.scanFindings = findings.length
  worker.scanSummary = findings.length === 0 ? "clean (0)" : `${findings.length} finding(s)`

  if (options.skipVerify) {
    worker.verifyOk = true
    worker.verifySummary = "skipped"
    worker.status = "verified"
    return worker
  }

  const verifyResult: VerifyRunResult = await runVerification(worker.worktreePath)
  worker.verifyOk = verifyResult.ok
  worker.verifySummary = verifyResult.ok ? "pass" : "fail"
  worker.status = verifyResult.ok ? "verified" : "failed"
  return worker
}

export function getSwarmSession(dir: string): SwarmSessionState | null {
  const gitCheck = isGitRepository(dir)
  if (!gitCheck.ok || !gitCheck.repoRoot) return null
  return sessionsByRepo.get(gitCheck.repoRoot) ?? null
}

export function formatSwarmStatusTable(session: SwarmSessionState): string {
  const header = [
    `Swarm (${session.mode.toUpperCase()}) — base: ${session.baseBranch}`,
    "ID | Label | Status | Files | /verify | /scan",
    "---|---|---|---|---|---",
  ]
  const rows = session.workers.map(
    (w) =>
      `${w.id} | ${w.label} | ${w.status} | ${w.changedFiles.length} | ${w.verifySummary} | ${w.scanSummary}`,
  )
  return [...header, ...rows].join("\n")
}

export function getSwarmDiff(dir: string, workerId: string): string {
  const session = getSwarmSession(dir)
  if (!session) throw new Error("No active /swarm session for this repository.")
  const worker = session.workers.find((w) => w.id === workerId || w.id.startsWith(workerId))
  if (!worker) throw new Error(`Swarm worker '${workerId}' not found.`)
  const diff = runGit(worker.worktreePath, ["diff", "HEAD"])
  const committedDiff = runGit(session.repoRoot, ["diff", `${session.baseBranch}...${worker.branch}`])
  return [committedDiff, diff].filter(Boolean).join("\n") || "(no changes)"
}

export function mergeSwarmWorktree(dir: string, workerId: string): { ok: boolean; message: string } {
  const session = getSwarmSession(dir)
  if (!session) throw new Error("No active /swarm session for this repository.")
  const worker = session.workers.find((w) => w.id === workerId || w.id.startsWith(workerId))
  if (!worker) throw new Error(`Swarm worker '${workerId}' not found.`)

  // Commit any pending changes in the worker worktree so git merge can apply them cleanly
  const dirty = listWorktreeChangedFiles(worker.worktreePath)
  if (dirty.length > 0) {
    runGit(worker.worktreePath, ["add", "-A"])
    runGit(worker.worktreePath, ["commit", "-m", `swarm(${worker.id}): ${worker.label}`])
  }

  runGit(session.repoRoot, ["merge", "--no-ff", worker.branch, "-m", `merge(swarm): apply ${worker.id}`])
  worker.status = "merged"
  return {
    ok: true,
    message: `Merged branch '${worker.branch}' into '${session.baseBranch}'. Run /swarm clean to remove temporary worktrees.`,
  }
}

export function cleanSwarmWorktrees(dir: string): { removed: number; message: string } {
  const gitCheck = isGitRepository(dir)
  if (!gitCheck.ok || !gitCheck.repoRoot) {
    throw new Error(gitCheck.hint ?? "Not a git repository.")
  }
  const repoRoot = gitCheck.repoRoot
  const session = sessionsByRepo.get(repoRoot)
  let removed = 0

  if (session) {
    for (const worker of session.workers) {
      try {
        if (fs.existsSync(worker.worktreePath)) {
          runGit(repoRoot, ["worktree", "remove", "--force", worker.worktreePath])
          removed++
        }
      } catch {
        fs.rmSync(worker.worktreePath, { recursive: true, force: true })
        removed++
      }
      try {
        runGit(repoRoot, ["branch", "-D", worker.branch])
      } catch {
        // branch already removed
      }
    }
    sessionsByRepo.delete(repoRoot)
  }

  try {
    runGit(repoRoot, ["worktree", "prune"])
  } catch {
    // ignore
  }

  const worktreesRoot = path.join(repoRoot, SWARM_WORKTREE_REL_DIR)
  if (fs.existsSync(worktreesRoot)) {
    fs.rmSync(worktreesRoot, { recursive: true, force: true })
  }

  return {
    removed,
    message: `Cleaned ${removed} swarm worktree(s) and temporary branches.`,
  }
}
