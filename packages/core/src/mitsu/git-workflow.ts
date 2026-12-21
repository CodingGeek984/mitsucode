import { execFileSync } from "child_process"
import fs from "fs"
import path from "path"
import { mergeScanResults } from "./findings-store.js"
import {
  isEnvSecretFile,
  loadGitignoreMatcher,
  scanContent,
  scanFiles,
  shouldIgnoreFile,
  toPosixPath,
  type Finding,
} from "./scanner.js"

export const MAX_REVIEW_DIFF_CHARS = 14_000

export interface ReviewPreparation {
  readonly ok: boolean
  readonly changedFiles: readonly string[]
  readonly diff: string
  readonly localFindings: readonly Finding[]
  readonly prompt: string
  readonly message: string
}

export interface CommitPreparation {
  readonly ok: boolean
  readonly blocked: boolean
  readonly stagedFiles: readonly string[]
  readonly blockingFindings: readonly Finding[]
  readonly allFindings: readonly Finding[]
  readonly suggestedMessage: string
  readonly diffStat: string
  readonly message: string
}

export interface CommitExecutionResult {
  readonly ok: boolean
  readonly output: string
  readonly message: string
}

function runGit(workspaceRoot: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: path.resolve(workspaceRoot),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 8000,
    maxBuffer: 8 * 1024 * 1024,
  })
}

export function isGitRepository(workspaceRoot: string): boolean {
  try {
    const out = runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"])
    return out.trim() === "true"
  } catch {
    return false
  }
}

export function getCurrentGitBranch(workspaceRoot: string): string {
  try {
    const out = runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()
    return out || "HEAD"
  } catch {
    return "unknown"
  }
}

export function getStagedFiles(workspaceRoot: string): string[] {
  try {
    const out = runGit(workspaceRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"])
    return out
      .split(/\r?\n/)
      .map((line) => toPosixPath(line.trim()).replace(/^\.\//, ""))
      .filter(Boolean)
  } catch {
    return []
  }
}

export function getWorkingDiff(workspaceRoot: string, maxChars = MAX_REVIEW_DIFF_CHARS): {
  readonly files: string[]
  readonly diff: string
} {
  const root = path.resolve(workspaceRoot)
  let diff = ""
  const files = new Set<string>()

  try {
    // Try diff against HEAD (combines staged + unstaged tracked changes).
    diff = runGit(root, ["diff", "HEAD", "--unified=3"])
    const nameOut = runGit(root, ["diff", "HEAD", "--name-only", "--diff-filter=ACMR"])
    for (const line of nameOut.split(/\r?\n/)) {
      const cleaned = toPosixPath(line.trim()).replace(/^\.\//, "")
      if (cleaned) files.add(cleaned)
    }
  } catch {
    // Repo may have no commits yet: combine staged + unstaged separately.
    const parts: string[] = []
    try {
      const staged = runGit(root, ["diff", "--cached", "--unified=3"])
      if (staged.trim()) parts.push(staged)
      for (const f of getStagedFiles(root)) files.add(f)
    } catch {
      // ignore
    }
    try {
      const unstaged = runGit(root, ["diff", "--unified=3"])
      if (unstaged.trim()) parts.push(unstaged)
      const names = runGit(root, ["diff", "--name-only", "--diff-filter=ACMR"])
      for (const line of names.split(/\r?\n/)) {
        const cleaned = toPosixPath(line.trim()).replace(/^\.\//, "")
        if (cleaned) files.add(cleaned)
      }
    } catch {
      // ignore
    }
    diff = parts.join("\n")
  }

  const trimmed = diff.trim()
  const bounded =
    trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 48)}\n... [diff truncated to ${maxChars} chars]`
  return { files: Array.from(files), diff: bounded }
}

/**
 * Extracts added lines from a unified diff, grouped per file, and runs local `/scan`
 * specifically on the changed lines so we avoid noise from untouched code.
 */
export function scanUnifiedDiffAddedLines(diff: string): Finding[] {
  const findings: Finding[] = []
  let currentFile = ""
  const addedByFile = new Map<string, string[]>()

  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = toPosixPath(line.slice(6).trim())
      continue
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@")) continue
    if (line.startsWith("+") && currentFile) {
      let list = addedByFile.get(currentFile)
      if (!list) {
        list = []
        addedByFile.set(currentFile, list)
      }
      list.push(line.slice(1))
    }
  }

  for (const [file, addedLines] of addedByFile.entries()) {
    if (shouldIgnoreFile(file)) continue
    const content = addedLines.join("\n")
    findings.push(...scanContent(file, content, { committedEnv: isEnvSecretFile(file) }))
  }

  return findings
}

export function isSecretOrCriticalFinding(finding: Finding): boolean {
  if (finding.severity === "CRITICAL") return true
  if (finding.ruleId.startsWith("SECRET_") || finding.ruleId === "COMMITTED_ENV_FILE") return true
  return false
}

export function prepareReview(workspaceRoot: string): ReviewPreparation {
  const root = path.resolve(workspaceRoot)
  if (!isGitRepository(root)) {
    return {
      ok: false,
      changedFiles: [],
      diff: "",
      localFindings: [],
      prompt: "",
      message: "Not a git repository — /review requires git diff.",
    }
  }

  const { files, diff } = getWorkingDiff(root, MAX_REVIEW_DIFF_CHARS)
  if (!diff) {
    return {
      ok: false,
      changedFiles: files,
      diff: "",
      localFindings: [],
      prompt: "",
      message: "Working tree has no diff to review.",
    }
  }

  const localFindings = scanUnifiedDiffAddedLines(diff)
  if (files.length > 0 && localFindings.length > 0) {
    mergeScanResults(root, files, localFindings, "static")
  }

  const scanSummary =
    localFindings.length === 0
      ? "Local 0-token /scan on changed lines: CLEAN (0 issues)."
      : [
          `Local 0-token /scan flagged ${localFindings.length} issue(s) on changed lines:`,
          ...localFindings
            .slice(0, 12)
            .map((f) => `- [${f.severity}] ${f.ruleId} in ${f.file}: ${f.title} (${f.snippet})`),
        ].join("\n")

  const prompt = [
    "Perform a focused, high-signal code review of the current git diff below.",
    "Prioritize: correctness bugs, edge cases, regressions, security issues, and performance bottlenecks.",
    "Skip stylistic nitpicks. Cite exact file paths and concise fixes.",
    "",
    scanSummary,
    "",
    "```diff",
    diff,
    "```",
  ].join("\n")

  return {
    ok: true,
    changedFiles: files,
    diff,
    localFindings,
    prompt,
    message: `Prepared diff review across ${files.length} file(s) · local /scan: ${localFindings.length} issue(s).`,
  }
}

export function generateConventionalCommitMessage(
  stagedFiles: readonly string[],
  stagedDiff: string,
  hint?: string,
): string {
  const cleanedHint = hint?.trim()
  if (cleanedHint) {
    if (/^(?:feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(?:\([^)]+\))?!?:/.test(cleanedHint)) {
      return cleanedHint
    }
  }

  const allDocs = stagedFiles.length > 0 && stagedFiles.every((f) => /\.(?:md|mdx|txt)$/i.test(f) || f.startsWith("docs/"))
  const allTests =
    stagedFiles.length > 0 && stagedFiles.every((f) => /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\./i.test(f))
  const allConfig =
    stagedFiles.length > 0 &&
    stagedFiles.every((f) => /\.(?:json|ya?ml|toml|lock)$/i.test(f) || f.startsWith(".github/"))

  let type = "feat"
  if (allDocs) type = "docs"
  else if (allTests) type = "test"
  else if (allConfig) type = "chore"
  else if (/\bfix(?:es|ed)?\b|\bbug\b|\bpatch\b/i.test(cleanedHint ?? stagedDiff.slice(0, 2000))) type = "fix"
  else if (/\brefactor\b/i.test(cleanedHint ?? "")) type = "refactor"

  // Derive a clean scope from common directory segment
  let scope = ""
  const dirs = stagedFiles
    .map((f) => {
      const parts = f.split("/")
      if (parts[0] === "packages" && parts.length >= 2) return parts[1]!
      if (parts[0] === "src" && parts.length >= 2) return parts[1]!
      return parts.length > 1 ? parts[0]! : ""
    })
    .filter(Boolean)
  const uniqueDirs = Array.from(new Set(dirs))
  if (uniqueDirs.length === 1 && /^[a-z0-9_-]{2,20}$/i.test(uniqueDirs[0]!)) {
    scope = `(${uniqueDirs[0]})`
  }

  if (cleanedHint) {
    return `${type}${scope}: ${cleanedHint}`
  }

  const subject =
    stagedFiles.length === 1
      ? `update ${path.posix.basename(stagedFiles[0]!)}`
      : stagedFiles.length <= 3
        ? `update ${stagedFiles.map((f) => path.posix.basename(f)).join(", ")}`
        : `update ${stagedFiles.length} files`

  return `${type}${scope}: ${subject}`
}

export function prepareCommit(workspaceRoot: string, userHint?: string): CommitPreparation {
  const root = path.resolve(workspaceRoot)
  if (!isGitRepository(root)) {
    return {
      ok: false,
      blocked: false,
      stagedFiles: [],
      blockingFindings: [],
      allFindings: [],
      suggestedMessage: "",
      diffStat: "",
      message: "Not a git repository — /commit requires git.",
    }
  }

  const stagedFiles = getStagedFiles(root)
  if (stagedFiles.length === 0) {
    return {
      ok: false,
      blocked: false,
      stagedFiles: [],
      blockingFindings: [],
      allFindings: [],
      suggestedMessage: "",
      diffStat: "",
      message: "No staged changes. Run `git add <files>` first, then run /commit.",
    }
  }

  const stagedDiff = runGit(root, ["diff", "--cached", "--unified=1"])
  let diffStat = ""
  try {
    diffStat = runGit(root, ["diff", "--cached", "--stat"]).trim()
  } catch {
    diffStat = `${stagedFiles.length} staged file(s)`
  }

  // Scan staged files (including staged .env files even if listed in .gitignore) + added diff lines
  const committedEnvFiles = new Set(stagedFiles.filter((f) => isEnvSecretFile(f)))
  const gitignore = loadGitignoreMatcher(root)
  const existingStaged = stagedFiles.filter((f) => fs.existsSync(path.join(root, f)))
  const fileFindings = scanFiles(root, existingStaged, { gitignore, committedEnvFiles })
  const diffFindings = scanUnifiedDiffAddedLines(stagedDiff)

  const byId = new Map<string, Finding>()
  for (const item of [...fileFindings, ...diffFindings]) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  const allFindings = Array.from(byId.values())
  mergeScanResults(root, stagedFiles, allFindings, "static")

  const blockingFindings = allFindings.filter(isSecretOrCriticalFinding)
  if (blockingFindings.length > 0) {
    return {
      ok: false,
      blocked: true,
      stagedFiles,
      blockingFindings,
      allFindings,
      suggestedMessage: "",
      diffStat,
      message: `COMMIT BLOCKED: ${blockingFindings.length} secret/CRITICAL finding(s) in staged changes. Review findings (ctrl+f) before committing.`,
    }
  }

  const suggestedMessage = generateConventionalCommitMessage(stagedFiles, stagedDiff, userHint)
  return {
    ok: true,
    blocked: false,
    stagedFiles,
    blockingFindings: [],
    allFindings,
    suggestedMessage,
    diffStat,
    message: `Staged scan clean (${stagedFiles.length} file(s)). Proposed commit: ${suggestedMessage}`,
  }
}

export function executeGitCommit(workspaceRoot: string, message: string): CommitExecutionResult {
  const trimmed = message.trim()
  if (!trimmed) {
    return { ok: false, output: "", message: "Commit message cannot be empty." }
  }
  try {
    const out = runGit(workspaceRoot, ["commit", "-m", trimmed])
    const firstLine = out.split(/\r?\n/).find((l) => l.trim()) ?? "Committed successfully."
    return { ok: true, output: out.trim(), message: firstLine }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, output: detail, message: `git commit failed: ${detail}` }
  }
}
