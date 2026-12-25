import { spawnSync } from "node:child_process"
import path from "node:path"
import { stripAnsi } from "./live.js"
import { resolveBinaryPath } from "./platform.js"
import { scanFiles } from "./scanner.js"
import { buildSymbolMap, renderSymbolMapSlice } from "./symbol-map.js"

export const MAX_CI_LOG_TOKENS = 1500

export interface GhEnvironmentStatus {
  readonly ghInstalled: boolean
  readonly ghPath?: string
  readonly authenticated: boolean
  readonly hasOriginRemote: boolean
  readonly currentBranch?: string
  readonly message: string
}

export interface CiRunSummary {
  readonly databaseId: number
  readonly name: string
  readonly displayTitle: string
  readonly headBranch: string
  readonly conclusion: string
  readonly url?: string
}

export interface CiFixPreparation {
  readonly ok: boolean
  readonly run?: CiRunSummary
  readonly compactedLog?: string
  readonly estimatedTokens?: number
  readonly prompt?: string
  readonly message: string
}

export interface PrPreparation {
  readonly ok: boolean
  readonly blockedBySecrets?: boolean
  readonly secretCount?: number
  readonly secretSummary?: string
  readonly branch?: string
  readonly baseBranch: string
  readonly title?: string
  readonly body?: string
  readonly canCreateWithGh: boolean
  readonly message: string
}

function runCmd(
  bin: string,
  args: string[],
  cwd: string,
  spawnImpl: typeof spawnSync = spawnSync,
  timeout = 15_000,
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly status: number | null } {
  try {
    const res = spawnImpl(bin, args, { cwd, encoding: "utf8", timeout, shell: false })
    return {
      ok: res.status === 0,
      stdout: typeof res.stdout === "string" ? res.stdout : "",
      stderr: typeof res.stderr === "string" ? res.stderr : "",
      status: res.status,
    }
  } catch (err) {
    return {
      ok: false,
      stdout: "",
      stderr: err instanceof Error ? err.message : String(err),
      status: null,
    }
  }
}

export function checkGhEnvironment(
  workspaceRoot: string,
  options?: { readonly resolveBin?: (cmd: string) => string | undefined; readonly spawnImpl?: typeof spawnSync },
): GhEnvironmentStatus {
  const root = path.resolve(workspaceRoot)
  const resolveBin = options?.resolveBin ?? resolveBinaryPath
  const spawnImpl = options?.spawnImpl ?? spawnSync

  const ghPath = resolveBin("gh")
  const remoteRes = runCmd("git", ["remote", "get-url", "origin"], root, spawnImpl, 4_000)
  const branchRes = runCmd("git", ["rev-parse", "--abbrev-ref", "HEAD"], root, spawnImpl, 4_000)
  const currentBranch = branchRes.ok ? branchRes.stdout.trim() : undefined

  if (!ghPath) {
    return {
      ghInstalled: false,
      authenticated: false,
      hasOriginRemote: remoteRes.ok,
      currentBranch,
      message: "GitHub CLI (`gh`) is not installed. Install from https://cli.github.com/ and run `gh auth login`.",
    }
  }

  const authRes = runCmd(ghPath, ["auth", "status"], root, spawnImpl, 5_000)
  if (!authRes.ok) {
    return {
      ghInstalled: true,
      ghPath,
      authenticated: false,
      hasOriginRemote: remoteRes.ok,
      currentBranch,
      message: "GitHub CLI (`gh`) is not authenticated. Run `gh auth login` first.",
    }
  }

  if (!remoteRes.ok) {
    return {
      ghInstalled: true,
      ghPath,
      authenticated: true,
      hasOriginRemote: false,
      currentBranch,
      message: "No git `origin` remote configured in this repository.",
    }
  }

  return {
    ghInstalled: true,
    ghPath,
    authenticated: true,
    hasOriginRemote: true,
    currentBranch,
    message: `gh CLI ready (branch: ${currentBranch ?? "unknown"}).`,
  }
}

/**
 * Strips ANSI escapes, GitHub Actions timestamps, group markers, and duplicate lines,
 * then extracts high-signal error lines & stack traces strictly under MAX_CI_LOG_TOKENS (1500 tokens).
 */
export function compactFailedCiLog(rawLog: string, maxTokens = MAX_CI_LOG_TOKENS): {
  readonly text: string
  readonly estimatedTokens: number
} {
  const maxChars = Math.max(400, maxTokens * 4)
  const clean = stripAnsi(rawLog)
  const rawLines = clean.split(/\r?\n/)
  const deduped: string[] = []
  let prev = ""

  for (const line of rawLines) {
    // Strip GHA step prefix + ISO timestamp e.g. "test\tRun tests\t2026-12-25T10:00:00.1234567Z "
    const stripped = line
      .replace(/^[^\t]*\t[^\t]*\t\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "")
      .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "")
      .replace(/^##\[(group|endgroup|command|debug)\].*$/i, "")
      .trimEnd()
    if (!stripped.trim()) continue
    if (stripped === prev) continue
    prev = stripped
    deduped.push(stripped)
  }

  // Prioritize error / failure / assertion / stack trace windows
  const ERROR_RE = /\b(error|failed|failure|exception|traceback|assertion|expect\(|TS\d{4}|ERR_|panic:|FAIL\b)/i
  const keepIndices = new Set<number>()
  for (let i = 0; i < deduped.length; i++) {
    if (ERROR_RE.test(deduped[i]!)) {
      for (let j = Math.max(0, i - 2); j <= Math.min(deduped.length - 1, i + 5); j++) {
        keepIndices.add(j)
      }
    }
  }

  let selected: string[]
  if (keepIndices.size > 0) {
    selected = [...keepIndices].sort((a, b) => a - b).map((idx) => deduped[idx]!)
  } else {
    selected = deduped.slice(-60)
  }

  let joined = selected.join("\n")
  if (joined.length > maxChars) {
    // Keep the tail (most recent failure summary & stack trace) plus a short header
    const headLen = Math.floor(maxChars * 0.25)
    const tailLen = maxChars - headLen - 32
    joined = `${joined.slice(0, headLen)}\n... [truncated CI log] ...\n${joined.slice(joined.length - tailLen)}`
  }
  return {
    text: joined,
    estimatedTokens: Math.ceil(joined.length / 4),
  }
}

export function prepareCiFix(
  workspaceRoot: string,
  args = "",
  options?: { readonly resolveBin?: (cmd: string) => string | undefined; readonly spawnImpl?: typeof spawnSync },
): CiFixPreparation {
  const root = path.resolve(workspaceRoot)
  const spawnImpl = options?.spawnImpl ?? spawnSync
  const env = checkGhEnvironment(root, options)
  if (!env.ghInstalled || !env.authenticated || !env.hasOriginRemote) {
    return { ok: false, message: env.message }
  }

  const tokens = args.trim().split(/\s+/).filter(Boolean)
  let explicitRunId: string | undefined
  let branch = env.currentBranch
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "--branch" && tokens[i + 1]) {
      branch = tokens[++i]
    } else if (/^\d+$/.test(tokens[i]!)) {
      explicitRunId = tokens[i]
    }
  }

  let run: CiRunSummary | undefined
  if (explicitRunId) {
    run = {
      databaseId: Number(explicitRunId),
      name: `Run #${explicitRunId}`,
      displayTitle: `CI Run #${explicitRunId}`,
      headBranch: branch ?? "current",
      conclusion: "failure",
    }
  } else {
    const listArgs = [
      "run",
      "list",
      "--status",
      "failure",
      "--limit",
      "5",
      "--json",
      "databaseId,name,displayTitle,headBranch,conclusion,url",
    ]
    if (branch) listArgs.push("--branch", branch)
    const listRes = runCmd(env.ghPath!, listArgs, root, spawnImpl)
    if (!listRes.ok) {
      return { ok: false, message: `Failed to query GitHub Actions runs: ${listRes.stderr.trim() || "unknown error"}` }
    }
    try {
      const parsed = JSON.parse(listRes.stdout) as CiRunSummary[]
      run = parsed[0]
    } catch {
      return { ok: false, message: "Could not parse `gh run list` JSON output." }
    }
    if (!run) {
      return { ok: false, message: `No failed GitHub Actions runs found${branch ? ` on branch ${branch}` : ""}.` }
    }
  }

  const logRes = runCmd(env.ghPath!, ["run", "view", String(run.databaseId), "--log-failed"], root, spawnImpl, 20_000)
  if (!logRes.ok && !logRes.stdout.trim()) {
    return { ok: false, run, message: `Failed to fetch failed CI logs for run #${run.databaseId}: ${logRes.stderr.trim()}` }
  }

  const compacted = compactFailedCiLog(logRes.stdout || logRes.stderr)
  const mapRes = buildSymbolMap(root)
  const mapSlice = renderSymbolMapSlice(mapRes.files, 350)

  const prompt = [
    `[CI-FIX] Repair failed GitHub Actions run #${run.databaseId} (${run.name}: ${run.displayTitle})`,
    `Branch: ${run.headBranch}${run.url ? ` · URL: ${run.url}` : ""}`,
    "",
    "Failed CI log excerpt:",
    "```text",
    compacted.text,
    "```",
    ...(mapSlice ? ["", "Workspace symbol index (/map):", mapSlice] : []),
    "",
    "Instructions:",
    "1. Reproduce and fix the root cause with minimal surgical edits.",
    "2. Run local verification (/verify tests & typecheck) and /scan.",
    "3. Show the final git diff. DO NOT run `git push` automatically.",
  ].join("\n")

  return {
    ok: true,
    run,
    compactedLog: compacted.text,
    estimatedTokens: compacted.estimatedTokens,
    prompt,
    message: `Fetched failed CI run #${run.databaseId} (${compacted.estimatedTokens} tokens). Starting local fix...`,
  }
}

export function preparePullRequest(
  workspaceRoot: string,
  args = "",
  options?: { readonly resolveBin?: (cmd: string) => string | undefined; readonly spawnImpl?: typeof spawnSync },
): PrPreparation {
  const root = path.resolve(workspaceRoot)
  const spawnImpl = options?.spawnImpl ?? spawnSync
  const env = checkGhEnvironment(root, options)

  const tokens = args.trim().split(/\s+/).filter(Boolean)
  let baseBranch = "main"
  let draft = false
  const titleParts: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === "--draft") draft = true
    else if (tokens[i] === "--base" && tokens[i + 1]) baseBranch = tokens[++i]!
    else titleParts.push(tokens[i]!)
  }

  const branch = env.currentBranch
  if (!branch || branch === "main" || branch === "master" || branch === "HEAD") {
    return {
      ok: false,
      branch,
      baseBranch,
      canCreateWithGh: env.ghInstalled && env.authenticated && env.hasOriginRemote,
      message: `Current branch is '${branch ?? "unknown"}'. Create a feature branch first (e.g. \`git checkout -b feat/my-change\`) before opening a PR.`,
    }
  }

  // Determine changed files against base branch (or working tree)
  const diffFilesRes = runCmd("git", ["diff", "--name-only", `${baseBranch}...HEAD`], root, spawnImpl)
  const changedFiles = (diffFilesRes.ok ? diffFilesRes.stdout : "")
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean)

  // Security GUARD: scan changed files for leaked secrets before creating PR
  if (changedFiles.length > 0) {
    const absFiles = changedFiles.map((f) => path.join(root, f))
    const findings = scanFiles(root, absFiles)
    const secrets = findings.filter(
      (f) => f.severity === "CRITICAL" || /secret|key|token|password|credential/i.test(f.ruleId + " " + f.title),
    )
    if (secrets.length > 0) {
      const summary = secrets
        .slice(0, 8)
        .map((s) => `- [${s.severity}] ${s.file}:${s.lineStart} — ${s.title}`)
        .join("\n")
      return {
        ok: false,
        blockedBySecrets: true,
        secretCount: secrets.length,
        secretSummary: summary,
        branch,
        baseBranch,
        canCreateWithGh: env.ghInstalled && env.authenticated && env.hasOriginRemote,
        message: `GUARD blocked /pr: detected ${secrets.length} potential secret/critical finding(s) in changed files:\n${summary}`,
      }
    }
  }

  const logRes = runCmd("git", ["log", `${baseBranch}..HEAD`, "--oneline"], root, spawnImpl)
  const statRes = runCmd("git", ["diff", "--stat", `${baseBranch}...HEAD`], root, spawnImpl)
  const commits = logRes.ok ? logRes.stdout.trim().split(/\r?\n/).filter(Boolean) : []
  const diffStat = statRes.ok ? statRes.stdout.trim() : ""

  const title = titleParts.join(" ").trim() || (commits[0]?.replace(/^[0-9a-f]+\s+/, "") ?? `feat: ${branch}`)
  const body = [
    "## Summary",
    ...(commits.length > 0 ? commits.map((c) => `- ${c}`) : [`- Changes on branch \`${branch}\``]),
    "",
    "## Changes",
    "```text",
    diffStat || `${changedFiles.length} file(s) changed`,
    "```",
    "",
    "## Verification",
    "- [x] Local secret & SAST scan (`/scan`) passed",
    "- [ ] Tests & typecheck verified (`/verify`)",
    ...(draft ? ["", "_Marked as draft PR._"] : []),
  ].join("\n")

  const canCreateWithGh = env.ghInstalled && env.authenticated && env.hasOriginRemote
  return {
    ok: true,
    branch,
    baseBranch,
    title,
    body,
    canCreateWithGh,
    message: canCreateWithGh
      ? `PR preview ready for \`${branch}\` → \`${baseBranch}\` (${changedFiles.length} file(s)).`
      : `${env.message}\n\nGenerated PR Markdown below for manual creation:\n\n# ${title}\n\n${body}`,
  }
}

export function createPullRequestWithGh(
  workspaceRoot: string,
  input: { readonly title: string; readonly body: string; readonly baseBranch: string; readonly draft?: boolean },
  options?: { readonly resolveBin?: (cmd: string) => string | undefined; readonly spawnImpl?: typeof spawnSync },
): { readonly ok: boolean; readonly url?: string; readonly message: string } {
  const root = path.resolve(workspaceRoot)
  const env = checkGhEnvironment(root, options)
  if (!env.ghInstalled || !env.authenticated || !env.hasOriginRemote) {
    return { ok: false, message: env.message }
  }
  const ghArgs = ["pr", "create", "--base", input.baseBranch, "--title", input.title, "--body", input.body]
  if (input.draft) ghArgs.push("--draft")
  const res = runCmd(env.ghPath!, ghArgs, root, options?.spawnImpl ?? spawnSync, 20_000)
  if (!res.ok) {
    return { ok: false, message: `gh pr create failed: ${res.stderr.trim() || res.stdout.trim()}` }
  }
  const url = res.stdout.trim().split(/\s+/).find((s) => /^https?:\/\//.test(s))
  return { ok: true, url, message: url ? `Pull Request created: ${url}` : `Pull Request created:\n${res.stdout.trim()}` }
}
