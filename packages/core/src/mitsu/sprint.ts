import fs from "fs"
import path from "path"
import { checkPathAccess, formatScopeBlocked } from "./scope.js"
import { recordFileBeforeMutation } from "./checkpoints.js"
import { recordModifiedFile } from "./auto-audit.js"
import { scanFiles, type Finding } from "./scanner.js"
import { mergeScanResults } from "./findings-store.js"
import { runVerification, type VerifyRunResult } from "./verify.js"

export interface BatchEditItem {
  readonly path: string
  readonly oldString: string
  readonly newString: string
  readonly replaceAll?: boolean
}

export interface BatchEditFileResult {
  readonly path: string
  readonly ok: boolean
  readonly replacements: number
  readonly error?: string
}

export interface BatchEditResult {
  readonly ok: boolean
  readonly results: readonly BatchEditFileResult[]
  readonly modifiedFiles: readonly string[]
  readonly summary: string
}

export interface PostSprintReport {
  readonly scanFindings: readonly Finding[]
  readonly verifyResult: VerifyRunResult
  readonly summary: string
  readonly ok: boolean
}

const sprintEnabledByKey = new Map<string, boolean>()

export function isSprintMode(key: string): boolean {
  return sprintEnabledByKey.get(key) === true
}

export function setSprintMode(key: string, enabled: boolean): boolean {
  sprintEnabledByKey.set(key, enabled)
  return enabled
}

export function toggleSprintMode(key: string): boolean {
  const next = !isSprintMode(key)
  sprintEnabledByKey.set(key, next)
  return next
}

export function buildSprintPrompt(task: string): string {
  const cleanTask = task.trim()
  return [
    "[SPRINT MODE — ULTRA-CONCISE HIGH-VELOCITY EXECUTION]",
    "Rules:",
    "1. Zero filler prose. State only the final concise summary (<= 5 lines) after edits complete.",
    "2. Gather all needed context in ONE parallel batch of read/grep/glob calls.",
    "3. Apply independent file changes in ONE batch using `multi_edit` (or parallel edit calls).",
    "4. Keep diffs minimal, surgical, and secure-by-default.",
    "5. After edits, MitsuCode will automatically run local /scan on touched files and /verify.",
    "",
    `Task: ${cleanTask}`,
  ].join("\n")
}

/**
 * Applies a batch of exact string replacements across one or more workspace files.
 * Independent files are processed cleanly with scope lock checks, checkpoint snapshots,
 * and auto-audit modification tracking.
 */
export async function applyBatchEdits(
  workspaceRoot: string,
  edits: readonly BatchEditItem[],
  options: { readonly mode?: string; readonly turnKey?: string } = {},
): Promise<BatchEditResult> {
  const root = path.resolve(workspaceRoot)
  if (edits.length === 0) {
    return { ok: false, results: [], modifiedFiles: [], summary: "No edits provided." }
  }

  // Group edits by resolved path so edits to different files can run concurrently
  // while multiple edits to the same file apply sequentially in order.
  const groups = new Map<string, { rawPath: string; items: BatchEditItem[] }>()
  for (const item of edits) {
    const abs = path.isAbsolute(item.path) ? path.resolve(item.path) : path.resolve(root, item.path)
    const existing = groups.get(abs)
    if (existing) {
      existing.items.push(item)
    } else {
      groups.set(abs, { rawPath: item.path, items: [item] })
    }
  }

  const results: BatchEditFileResult[] = []
  const modifiedFiles: string[] = []

  await Promise.all(
    Array.from(groups.entries()).map(async ([absPath, group]) => {
      const access = checkPathAccess(absPath, "write", root)
      if (!access.allowed) {
        for (const item of group.items) {
          results.push({
            path: item.path,
            ok: false,
            replacements: 0,
            error: formatScopeBlocked("write", item.path, access),
          })
        }
        return
      }

      if (!fs.existsSync(absPath)) {
        for (const item of group.items) {
          results.push({
            path: item.path,
            ok: false,
            replacements: 0,
            error: `File not found: ${item.path}`,
          })
        }
        return
      }

      let content: string
      try {
        content = fs.readFileSync(absPath, "utf8")
      } catch (err) {
        for (const item of group.items) {
          results.push({
            path: item.path,
            ok: false,
            replacements: 0,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        return
      }

      let nextContent = content
      let totalReplacements = 0
      const fileErrors: string[] = []

      for (const item of group.items) {
        if (item.oldString === item.newString) {
          fileErrors.push(`oldString and newString are identical in ${item.path}`)
          continue
        }
        const occurrences = nextContent.split(item.oldString).length - 1
        if (occurrences === 0) {
          fileErrors.push(`Could not find oldString in ${item.path}`)
          continue
        }
        if (occurrences > 1 && !item.replaceAll) {
          fileErrors.push(`Found ${occurrences} matches for oldString in ${item.path}; set replaceAll: true or add context`)
          continue
        }
        if (item.replaceAll) {
          nextContent = nextContent.split(item.oldString).join(item.newString)
          totalReplacements += occurrences
        } else {
          const idx = nextContent.indexOf(item.oldString)
          nextContent = nextContent.slice(0, idx) + item.newString + nextContent.slice(idx + item.oldString.length)
          totalReplacements += 1
        }
      }

      if (fileErrors.length > 0) {
        results.push({
          path: group.rawPath,
          ok: false,
          replacements: 0,
          error: fileErrors.join("; "),
        })
        return
      }

      if (nextContent !== content) {
        const rel = path.relative(root, absPath).split(path.sep).join("/")
        recordFileBeforeMutation(root, rel, {
          turnKey: options.turnKey ?? `multi_edit:${Date.now()}`,
          mode: options.mode ?? "Vibe-Build",
          promptSummary: `multi_edit ${rel}`,
        })
        fs.writeFileSync(absPath, nextContent, "utf8")
        recordModifiedFile(root, rel)
        modifiedFiles.push(rel)
      }

      results.push({
        path: group.rawPath,
        ok: true,
        replacements: totalReplacements,
      })
    }),
  )

  const ok = results.every((r) => r.ok)
  const succeeded = results.filter((r) => r.ok).length
  const failed = results.length - succeeded
  const totalReps = results.reduce((sum, r) => sum + r.replacements, 0)
  const summary =
    failed === 0
      ? `Batch edited ${succeeded} file(s) (${totalReps} replacement${totalReps === 1 ? "" : "s"}).`
      : `Batch edit completed with ${succeeded} succeeded, ${failed} failed.`

  return { ok, results, modifiedFiles, summary }
}

/**
 * Runs instant zero-token local /scan on touched files + /verify after a sprint turn.
 */
export function runPostSprintChecks(
  workspaceRoot: string,
  touchedFiles?: readonly string[],
): PostSprintReport {
  const root = path.resolve(workspaceRoot)
  const filesToScan = touchedFiles && touchedFiles.length > 0 ? [...touchedFiles] : []
  const findings = filesToScan.length > 0 ? scanFiles(root, filesToScan) : []
  if (findings.length > 0) {
    mergeScanResults(root, filesToScan, findings)
  }
  const verifyResult = runVerification(root)
  const hasCriticalOrHigh = findings.some((f) => f.severity === "CRITICAL" || f.severity === "HIGH")
  const ok = !hasCriticalOrHigh && (verifyResult.ok || verifyResult.checks.length === 0)
  const summary = [
    `Sprint /scan: ${findings.length} finding(s)`,
    `Sprint /verify: ${verifyResult.checks.length === 0 ? "no checks configured" : verifyResult.ok ? "PASS" : "FAIL"}`,
  ].join(" · ")

  return {
    scanFindings: findings,
    verifyResult,
    summary,
    ok,
  }
}
