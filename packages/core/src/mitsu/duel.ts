import { execFileSync, spawn } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { resolveBinaryPath, terminateProcessTree } from "./platform.js"
import { scanFiles } from "./scanner.js"
import { beginUndoTransaction, captureAfterFileMutation, captureBeforeFileMutation, commitUndoTransaction, ensureGitExcludeEntries } from "./undo.js"
import { runVerification } from "./verify.js"

export const DUEL_WORKTREE_REL_DIR = ".mitsu/duel-worktrees"

export interface DuelFighterRunMetrics {
  readonly ttftMs: number
  readonly totalMs: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly tokPerSec: number
  readonly error?: string
}

export interface DuelFighterRecord {
  readonly slot: "a" | "b"
  readonly model: string
  readonly branch: string
  readonly worktreePath: string
  status: "pending" | "running" | "done" | "failed"
  metrics: DuelFighterRunMetrics
  changedFiles: string[]
  linesAdded: number
  linesRemoved: number
  verifyOk: boolean | null
  verifySummary: string
  scanIssues: number
  diffText: string
}

export interface DuelSession {
  readonly id: string
  readonly repoRoot: string
  readonly task: string
  readonly createdAt: string
  readonly fighters: { readonly a: DuelFighterRecord; readonly b: DuelFighterRecord }
}

export type DuelFighterExecutor = (input: {
  readonly slot: "a" | "b"
  readonly model: string
  readonly worktreePath: string
  readonly task: string
}) => Promise<DuelFighterRunMetrics>

const activeDuels = new Map<string, DuelSession>()

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function runGitLines(cwd: string, args: readonly string[]): string[] {
  const out = execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  return out.split(/\r?\n/).filter((l) => l.length > 0)
}

export function checkGitWorktreeSupport(dir: string): { readonly ok: boolean; readonly repoRoot?: string; readonly message: string } {
  try {
    const repoRoot = runGit(path.resolve(dir), ["rev-parse", "--show-toplevel"])
    runGit(repoRoot, ["worktree", "list"])
    return { ok: true, repoRoot, message: `git worktree ready (${repoRoot})` }
  } catch {
    return { ok: false, message: "Not a git repository or git worktree unavailable." }
  }
}

function extractPorcelainPaths(line: string): string[] {
  const raw = line.slice(3).trim()
  if (!raw) return []
  if (raw.includes(" -> ")) {
    return raw.split(" -> ").map((p) => p.trim().replace(/^"|"$/g, "")).filter(Boolean)
  }
  return [raw.replace(/^"|"$/g, "")]
}

function copyDirtyWorkingFiles(repoRoot: string, destWorktree: string): void {
  try {
    const lines = runGitLines(repoRoot, ["status", "--porcelain"])
    for (const line of lines) {
      for (const rel of extractPorcelainPaths(line)) {
        if (!rel || rel.startsWith(".mitsu/")) continue
        const src = path.join(repoRoot, rel)
        const dst = path.join(destWorktree, rel)
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          fs.mkdirSync(path.dirname(dst), { recursive: true })
          fs.copyFileSync(src, dst)
        }
      }
    }
  } catch {
    // non-fatal
  }
}

function collectWorktreeDiff(worktreePath: string): {
  readonly changedFiles: string[]
  readonly linesAdded: number
  readonly linesRemoved: number
  readonly diffText: string
} {
  try {
    // Preserve leading space in porcelain status lines (e.g. " M file.ts", "R  a.ts -> b.ts")
    const porcelainLines = runGitLines(worktreePath, ["status", "--porcelain"])
    const changedFiles = [
      ...new Set(
        porcelainLines
          .flatMap((l) => extractPorcelainPaths(l))
          .filter((f) => Boolean(f) && !f.startsWith(".mitsu/")),
      ),
    ]

    const numstat = runGit(worktreePath, ["diff", "--numstat"])
    let linesAdded = 0
    let linesRemoved = 0
    for (const line of numstat.split(/\r?\n/)) {
      const [add, del] = line.split("\t")
      if (add && /^\d+$/.test(add)) linesAdded += Number(add)
      if (del && /^\d+$/.test(del)) linesRemoved += Number(del)
    }

    // Count lines in brand-new untracked files
    for (const line of porcelainLines) {
      if (!line.startsWith("?? ")) continue
      const rel = line.slice(3).trim()
      const abs = path.join(worktreePath, rel)
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        linesAdded += fs.readFileSync(abs, "utf8").split(/\r?\n/).length
      }
    }

    const diffText = runGit(worktreePath, ["diff"])
    return { changedFiles, linesAdded, linesRemoved, diffText }
  } catch {
    return { changedFiles: [], linesAdded: 0, linesRemoved: 0, diffText: "" }
  }
}

export function parseDuelCommand(input: string): {
  readonly modelA?: string
  readonly modelB?: string
  readonly task: string
} | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  const vsMatch = /^(\S+)\s+vs\s+(\S+)\s+([\s\S]+)$/i.exec(trimmed)
  if (vsMatch) {
    return {
      modelA: vsMatch[1]!.trim(),
      modelB: vsMatch[2]!.trim(),
      task: vsMatch[3]!.trim().replace(/^["']|["']$/g, ""),
    }
  }
  return { task: trimmed.replace(/^["']|["']$/g, "") }
}

export function getActiveDuel(repoRoot: string): DuelSession | null {
  const check = checkGitWorktreeSupport(repoRoot)
  if (!check.ok || !check.repoRoot) return null
  return activeDuels.get(check.repoRoot) ?? null
}

export function cleanupDuel(repoRoot: string): { readonly ok: boolean; readonly message: string } {
  const check = checkGitWorktreeSupport(repoRoot)
  const root = check.repoRoot ?? path.resolve(repoRoot)
  const duel = activeDuels.get(root)
  if (!duel) return { ok: true, message: "No active /duel worktrees to clean." }

  for (const fighter of [duel.fighters.a, duel.fighters.b]) {
    try {
      runGit(root, ["worktree", "remove", "--force", fighter.worktreePath])
    } catch {
      try {
        fs.rmSync(fighter.worktreePath, { recursive: true, force: true })
      } catch {
        // ignore
      }
    }
    try {
      runGit(root, ["branch", "-D", fighter.branch])
    } catch {
      // ignore if branch already gone
    }
  }
  try {
    runGit(root, ["worktree", "prune"])
  } catch {
    // ignore
  }
  activeDuels.delete(root)
  return { ok: true, message: `Cleaned up /duel ${duel.id} worktrees and temporary branches.` }
}

export async function runDuel(input: {
  readonly workspaceRoot: string
  readonly modelA: string
  readonly modelB: string
  readonly task: string
  readonly executeFighter: DuelFighterExecutor
  readonly skipVerify?: boolean
}): Promise<{ readonly ok: boolean; readonly session?: DuelSession; readonly message: string }> {
  const check = checkGitWorktreeSupport(input.workspaceRoot)
  if (!check.ok || !check.repoRoot) {
    return { ok: false, message: check.message }
  }
  const repoRoot = check.repoRoot
  if (activeDuels.has(repoRoot)) {
    cleanupDuel(repoRoot)
  }

  ensureGitExcludeEntries(repoRoot, [`${DUEL_WORKTREE_REL_DIR}/`])
  const duelId = crypto.randomBytes(3).toString("hex")
  const baseDir = path.join(repoRoot, DUEL_WORKTREE_REL_DIR)
  fs.mkdirSync(baseDir, { recursive: true })

  const createFighter = (slot: "a" | "b", model: string): DuelFighterRecord => {
    const branch = `mitsu-duel/${duelId}-${slot}`
    const worktreePath = path.join(baseDir, `${duelId}-${slot}`)
    runGit(repoRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"])
    copyDirtyWorkingFiles(repoRoot, worktreePath)
    return {
      slot,
      model,
      branch,
      worktreePath,
      status: "running",
      metrics: { ttftMs: 0, totalMs: 0, inputTokens: 0, outputTokens: 0, tokPerSec: 0 },
      changedFiles: [],
      linesAdded: 0,
      linesRemoved: 0,
      verifyOk: null,
      verifySummary: "not run",
      scanIssues: 0,
      diffText: "",
    }
  }

  let fighterA: DuelFighterRecord
  let fighterB: DuelFighterRecord
  try {
    fighterA = createFighter("a", input.modelA)
    fighterB = createFighter("b", input.modelB)
  } catch (err) {
    return { ok: false, message: `Failed to create duel git worktrees: ${err instanceof Error ? err.message : String(err)}` }
  }

  const session: DuelSession = {
    id: duelId,
    repoRoot,
    task: input.task,
    createdAt: new Date().toISOString(),
    fighters: { a: fighterA, b: fighterB },
  }
  activeDuels.set(repoRoot, session)

  const runOne = async (fighter: DuelFighterRecord) => {
    const started = Date.now()
    try {
      const metrics = await input.executeFighter({
        slot: fighter.slot,
        model: fighter.model,
        worktreePath: fighter.worktreePath,
        task: input.task,
      })
      fighter.metrics = metrics
      const diff = collectWorktreeDiff(fighter.worktreePath)
      fighter.changedFiles = diff.changedFiles
      fighter.linesAdded = diff.linesAdded
      fighter.linesRemoved = diff.linesRemoved
      fighter.diffText = diff.diffText

      if (diff.changedFiles.length > 0) {
        const absChanged = diff.changedFiles.map((f) => path.join(fighter.worktreePath, f))
        fighter.scanIssues = scanFiles(fighter.worktreePath, absChanged).length
      }

      if (!input.skipVerify) {
        const ver = runVerification(fighter.worktreePath)
        fighter.verifyOk = ver.ok
        fighter.verifySummary = ver.summary
      } else {
        fighter.verifyOk = true
        fighter.verifySummary = "skipped"
      }
      fighter.status = metrics.error ? "failed" : "done"
    } catch (err) {
      fighter.status = "failed"
      fighter.metrics = {
        ttftMs: 0,
        totalMs: Date.now() - started,
        inputTokens: 0,
        outputTokens: 0,
        tokPerSec: 0,
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  await Promise.allSettled([runOne(fighterA), runOne(fighterB)])

  return {
    ok: true,
    session,
    message: formatDuelVerdictTable(session),
  }
}

export function pickDuelWinner(
  workspaceRoot: string,
  slot: "a" | "b",
): { readonly ok: boolean; readonly appliedFiles?: readonly string[]; readonly message: string } {
  const check = checkGitWorktreeSupport(workspaceRoot)
  if (!check.ok || !check.repoRoot) return { ok: false, message: check.message }
  const repoRoot = check.repoRoot
  const duel = activeDuels.get(repoRoot)
  if (!duel) return { ok: false, message: "No active /duel session found." }

  const winner = duel.fighters[slot]
  const applied: string[] = []
  beginUndoTransaction(repoRoot, `duel pick ${slot} (${winner.model})`)

  for (const rel of winner.changedFiles) {
    const src = path.join(winner.worktreePath, rel)
    const dst = path.join(repoRoot, rel)
    captureBeforeFileMutation(repoRoot, dst)
    if (fs.existsSync(src) && fs.statSync(src).isFile()) {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      fs.copyFileSync(src, dst)
    } else if (fs.existsSync(dst)) {
      fs.rmSync(dst, { force: true })
    }
    captureAfterFileMutation(repoRoot, dst)
    applied.push(rel)
  }

  const cp = commitUndoTransaction(repoRoot)
  cleanupDuel(repoRoot)
  return {
    ok: true,
    appliedFiles: applied,
    message: `Applied winner [${slot.toUpperCase()}: ${winner.model}] (${applied.length} file(s))` +
      (cp ? ` · snapshot #${cp.id} saved (/undo to revert)` : "") +
      ". Cleaned up duel worktrees.",
  }
}

export function formatDuelVerdictTable(session: DuelSession): string {
  const a = session.fighters.a
  const b = session.fighters.b
  const fmtVerify = (f: DuelFighterRecord) => (f.verifyOk === null ? "N/A" : f.verifyOk ? "PASS" : "FAIL")
  const fmtFiles = (f: DuelFighterRecord) => `${f.changedFiles.length} (+${f.linesAdded}/-${f.linesRemoved})`
  return [
    `Duel #${session.id} Verdict — "${session.task.slice(0, 60)}"`,
    "",
    `| Metric | [A] ${a.model} | [B] ${b.model} |`,
    `| :--- | :--- | :--- |`,
    `| Status | ${a.status.toUpperCase()} | ${b.status.toUpperCase()} |`,
    `| Verify | ${fmtVerify(a)} | ${fmtVerify(b)} |`,
    `| Scan Issues | ${a.scanIssues} | ${b.scanIssues} |`,
    `| Files / Lines | ${fmtFiles(a)} | ${fmtFiles(b)} |`,
    `| TTFT | ${a.metrics.ttftMs}ms | ${b.metrics.ttftMs}ms |`,
    `| Total Time | ${(a.metrics.totalMs / 1000).toFixed(2)}s | ${(b.metrics.totalMs / 1000).toFixed(2)}s |`,
    `| Speed | ${a.metrics.tokPerSec.toFixed(1)} tok/s | ${b.metrics.tokPerSec.toFixed(1)} tok/s |`,
    "",
    "Next: `/duel diff a` · `/duel diff b` · `/duel pick a|b` · `/duel clean`",
  ].join("\n")
}

/**
 * Default live CLI fighter executor: spawns `mitsucode run --archived --auto -m <model>`
 * strictly on the assigned model (NO fallback) inside the fighter's isolated git worktree,
 * measuring TTFT, total elapsed time, and approximate output token rate.
 */
export function createCliDuelExecutor(options?: { readonly timeoutMs?: number }): DuelFighterExecutor {
  const timeoutMs = options?.timeoutMs ?? 120_000
  return ({ model, worktreePath, task }) =>
    new Promise((resolve) => {
      const bin =
        resolveBinaryPath("mitsucode") ??
        [
          path.join(process.env.HOME ?? "", ".local", "bin", "mitsucode"),
          path.join(process.env.HOME ?? "", ".bun", "bin", "mitsucode"),
        ].find((p) => p && fs.existsSync(p)) ??
        "mitsucode"
      const started = Date.now()
      let ttftMs = 0
      let outputChars = 0
      let stderr = ""

      const proc = spawn(bin, ["run", "--archived", "--auto", "-m", model, task], {
        cwd: worktreePath,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        shell: false,
      })

      const timer = setTimeout(() => {
        if (proc.pid) terminateProcessTree(proc.pid)
      }, timeoutMs)

      proc.stdout?.setEncoding("utf8")
      proc.stdout?.on("data", (chunk: string) => {
        if (ttftMs === 0 && chunk.trim().length > 0) ttftMs = Date.now() - started
        outputChars += chunk.length
      })
      proc.stderr?.setEncoding("utf8")
      proc.stderr?.on("data", (chunk: string) => {
        stderr += chunk
      })

      proc.on("close", (code) => {
        clearTimeout(timer)
        const totalMs = Math.max(1, Date.now() - started)
        const outputTokens = Math.ceil(outputChars / 4)
        const tokPerSec = Number((outputTokens / (totalMs / 1000)).toFixed(1))
        resolve({
          ttftMs: ttftMs || totalMs,
          totalMs,
          inputTokens: Math.ceil(task.length / 4),
          outputTokens,
          tokPerSec,
          ...(code !== 0 ? { error: stderr.trim().slice(0, 240) || `Exited with code ${code}` } : {}),
        })
      })
      proc.on("error", (err) => {
        clearTimeout(timer)
        resolve({
          ttftMs: 0,
          totalMs: Date.now() - started,
          inputTokens: 0,
          outputTokens: 0,
          tokPerSec: 0,
          error: err.message,
        })
      })
    })
}

// Guaranteed cleanup of any leftover duel worktrees on process exit
let exitRegistered = false
export function ensureDuelExitCleanup(): void {
  if (exitRegistered) return
  exitRegistered = true
  process.once("exit", () => {
    for (const root of [...activeDuels.keys()]) {
      cleanupDuel(root)
    }
  })
}
ensureDuelExitCleanup()
