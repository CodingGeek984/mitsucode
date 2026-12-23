import fs from "fs"
import path from "path"
import { getStagedFiles, isGitRepository, isSecretOrCriticalFinding, scanUnifiedDiffAddedLines } from "./git-workflow.js"
import { execFileSync } from "child_process"
import { getOpenSummary, mergeScanResults } from "./findings-store.js"
import {
  isEnvSecretFile,
  loadGitignoreMatcher,
  scanFiles,
  type Finding,
} from "./scanner.js"
import { collectWorkspaceFiles } from "./auto-audit.js"

export const MITSU_HOOK_MARKER = "# mitsucode-precommit-guard"

export interface HookInstallResult {
  readonly ok: boolean
  readonly status: "installed" | "already-installed" | "removed" | "not-git" | "not-installed" | "error"
  readonly hookPath?: string
  readonly message: string
}

export interface StagedScanResult {
  readonly ok: boolean
  readonly scannedFiles: readonly string[]
  readonly findings: readonly Finding[]
  readonly blockingFindings: readonly Finding[]
  readonly summary: string
}

const HOOK_SNIPPET = `
${MITSU_HOOK_MARKER}
if command -v mitsucode >/dev/null 2>&1; then
  mitsucode scan --staged || exit 1
elif command -v bun >/dev/null 2>&1 && [ -f "packages/cli/src/index.ts" ]; then
  bun run --cwd packages/cli src/index.ts scan --staged "$PWD" || exit 1
fi
`

export function resolvePreCommitHookPath(workspaceRoot: string): string | undefined {
  const root = path.resolve(workspaceRoot)
  const gitEntry = path.join(root, ".git")
  if (!fs.existsSync(gitEntry)) return undefined
  try {
    const stat = fs.statSync(gitEntry)
    if (stat.isDirectory()) {
      return path.join(gitEntry, "hooks", "pre-commit")
    }
    // Worktree / submodule .git file pointing to gitdir
    const raw = fs.readFileSync(gitEntry, "utf8")
    const m = /^gitdir:\s*(.+)$/im.exec(raw)
    if (m?.[1]) {
      const gitDir = path.resolve(root, m[1].trim())
      return path.join(gitDir, "hooks", "pre-commit")
    }
  } catch {
    return undefined
  }
  return undefined
}

function makeHookExecutable(hookPath: string): void {
  if (process.platform === "win32") return
  try {
    fs.chmodSync(hookPath, 0o755)
  } catch {
    // non-fatal on filesystems without POSIX mode bits
  }
}

export function installPreCommitHook(workspaceRoot: string): HookInstallResult {
  const hookPath = resolvePreCommitHookPath(workspaceRoot)
  if (!hookPath) {
    return {
      ok: false,
      status: "not-git",
      message: "Not a git repository — cannot install .git/hooks/pre-commit.",
    }
  }

  try {
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    if (fs.existsSync(hookPath)) {
      const existing = fs.readFileSync(hookPath, "utf8").replace(/\r\n/g, "\n")
      if (existing.includes(MITSU_HOOK_MARKER)) {
        makeHookExecutable(hookPath)
        return {
          ok: true,
          status: "already-installed",
          hookPath,
          message: `MitsuCode pre-commit guard is already installed at ${path.relative(workspaceRoot, hookPath)}.`,
        }
      }
      fs.writeFileSync(hookPath, `${existing.trimEnd()}\n${HOOK_SNIPPET.replace(/\r\n/g, "\n")}`, "utf8")
      makeHookExecutable(hookPath)
      return {
        ok: true,
        status: "installed",
        hookPath,
        message: `Appended MitsuCode secret guard to existing ${path.relative(workspaceRoot, hookPath)}.`,
      }
    }

    const script = `#!/usr/bin/env sh\nset -e\n${HOOK_SNIPPET.replace(/\r\n/g, "\n")}`
    fs.writeFileSync(hookPath, script, "utf8")
    makeHookExecutable(hookPath)
    return {
      ok: true,
      status: "installed",
      hookPath,
      message: `Installed MitsuCode pre-commit guard at ${path.relative(workspaceRoot, hookPath)} (runs \`mitsucode scan --staged\`).`,
    }
  } catch (error) {
    return {
      ok: false,
      status: "error",
      hookPath,
      message: `Failed to install pre-commit hook: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export function runStagedOrWorkspaceScan(
  workspaceRoot: string,
  options?: { readonly staged?: boolean },
): StagedScanResult {
  const root = path.resolve(workspaceRoot)
  const staged = options?.staged === true

  let files: string[] = []
  let diffFindings: Finding[] = []

  if (staged && isGitRepository(root)) {
    files = getStagedFiles(root)
    if (files.length === 0) {
      return {
        ok: true,
        scannedFiles: [],
        findings: [],
        blockingFindings: [],
        summary: "[MitsuCode Scan] No staged files to scan [0 tokens].",
      }
    }
    try {
      const stagedDiff = execFileSync("git", ["diff", "--cached", "--unified=0"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5000,
      })
      diffFindings = scanUnifiedDiffAddedLines(stagedDiff)
    } catch {
      // Fall back to file scan only
    }
  } else {
    files = collectWorkspaceFiles(root)
  }

  const gitignore = loadGitignoreMatcher(root)
  const committedEnvFiles = new Set(files.filter((f) => isEnvSecretFile(f)))
  const existing = files.filter((f) => fs.existsSync(path.join(root, f)))
  const fileFindings = scanFiles(root, existing, { gitignore, committedEnvFiles })

  const byId = new Map<string, Finding>()
  for (const item of [...fileFindings, ...diffFindings]) {
    if (!byId.has(item.id)) byId.set(item.id, item)
  }
  const findings = Array.from(byId.values())
  if (files.length > 0) {
    mergeScanResults(root, files, findings, "static")
  }

  const blockingFindings = findings.filter(isSecretOrCriticalFinding)
  const summaryStats = getOpenSummary(findings)
  const modeLabel = staged ? "staged" : "workspace"
  const summary =
    blockingFindings.length > 0
      ? `[MitsuCode Scan] BLOCKED (${modeLabel}): ${blockingFindings.length} secret/CRITICAL finding(s) across ${files.length} file(s).`
      : findings.length === 0
        ? `[MitsuCode Scan] Clean (${modeLabel}): 0 issues across ${files.length} file(s) [0 tokens].`
        : `[MitsuCode Scan] Passed (${modeLabel}) with warnings: ${summaryStats.high} HIGH, ${summaryStats.medium} MED, ${summaryStats.low} LOW across ${files.length} file(s).`

  return {
    ok: blockingFindings.length === 0,
    scannedFiles: files,
    findings,
    blockingFindings,
    summary,
  }
}
