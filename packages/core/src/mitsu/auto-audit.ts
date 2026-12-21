import { execFileSync } from "child_process"
import fs from "fs"
import path from "path"
import {
  createFindingId,
  isEnvSecretFile,
  loadGitignoreMatcher,
  MAX_SCAN_FILE_BYTES,
  scanFiles,
  shouldIgnoreFile,
  toPosixPath,
  type Finding,
  type FindingSeverity,
} from "./scanner.js"
import { getOpenSummary, mergeScanResults, type OpenFindingsSummary } from "./findings-store.js"

export interface AutoAuditConfig {
  autoAudit: boolean
  deepAudit: boolean
}

export interface AutoAuditReport {
  readonly scannedFiles: string[]
  readonly summary: OpenFindingsSummary
  readonly newFindings: Finding[]
  readonly resolvedFindings: Finding[]
  readonly message: string
}

const DEFAULT_CONFIG: AutoAuditConfig = {
  autoAudit: true,
  deepAudit: false,
}

const memoryConfigs = new Map<string, AutoAuditConfig>()
const modifiedByWorkspace = new Map<string, Set<string>>()
const scanningByWorkspace = new Map<string, boolean>()
const listeners = new Set<() => void>()

function auditConfigPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "audit-config.json")
}

function notify() {
  for (const listener of listeners) listener()
}

export function subscribeAutoAudit(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getAutoAuditConfig(workspaceRoot: string): AutoAuditConfig {
  const root = path.resolve(workspaceRoot)
  try {
    const file = auditConfigPath(root)
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AutoAuditConfig>
      const cfg: AutoAuditConfig = {
        autoAudit: typeof parsed.autoAudit === "boolean" ? parsed.autoAudit : DEFAULT_CONFIG.autoAudit,
        deepAudit: typeof parsed.deepAudit === "boolean" ? parsed.deepAudit : DEFAULT_CONFIG.deepAudit,
      }
      memoryConfigs.set(root, cfg)
      return cfg
    }
  } catch {
    // Fall back to memory/defaults.
  }
  return memoryConfigs.get(root) ?? { ...DEFAULT_CONFIG }
}

export function setAutoAuditConfig(workspaceRoot: string, patch: Partial<AutoAuditConfig>): AutoAuditConfig {
  const root = path.resolve(workspaceRoot)
  const next: AutoAuditConfig = { ...getAutoAuditConfig(root), ...patch }
  memoryConfigs.set(root, next)
  try {
    fs.mkdirSync(path.join(root, ".mitsucode"), { recursive: true })
    fs.writeFileSync(auditConfigPath(root), `${JSON.stringify(next, null, 2)}\n`, "utf8")
  } catch {
    // Keep in-memory state if disk write fails.
  }
  notify()
  return next
}

export function isAutoAuditScanning(workspaceRoot: string): boolean {
  return scanningByWorkspace.get(path.resolve(workspaceRoot)) === true
}

export function recordModifiedFile(workspaceRoot: string, filePath: string): void {
  const root = path.resolve(workspaceRoot)
  const rel = toPosixPath(path.isAbsolute(filePath) ? path.relative(root, filePath) : filePath).replace(/^\.\//, "")
  if (!rel || rel.startsWith("..") || shouldIgnoreFile(rel)) return
  let set = modifiedByWorkspace.get(root)
  if (!set) {
    set = new Set<string>()
    modifiedByWorkspace.set(root, set)
  }
  set.add(rel)
}

export function consumeModifiedFiles(workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot)
  const set = modifiedByWorkspace.get(root)
  if (!set) return []
  const items = Array.from(set)
  set.clear()
  return items
}

export function collectGitChangedFiles(workspaceRoot: string): string[] {
  const root = path.resolve(workspaceRoot)
  if (!fs.existsSync(path.join(root, ".git"))) return []
  try {
    const out = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    })
    const files: string[] = []
    for (const line of out.split(/\r?\n/)) {
      if (!line.trim()) continue
      // Porcelain format: XY <path> or XY <old> -> <new>
      const body = line.slice(3).trim()
      const file = body.includes(" -> ") ? body.split(" -> ").at(-1)!.trim() : body
      const cleaned = file.replace(/^"|"$/g, "")
      if (cleaned && !shouldIgnoreFile(cleaned) && fs.existsSync(path.join(root, cleaned))) {
        files.push(toPosixPath(cleaned))
      }
    }
    return files
  } catch {
    return []
  }
}

export function collectCommittedEnvFiles(workspaceRoot: string): Set<string> {
  const root = path.resolve(workspaceRoot)
  const tracked = new Set<string>()
  if (!fs.existsSync(path.join(root, ".git"))) return tracked
  try {
    const out = execFileSync("git", ["ls-files"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    })
    for (const line of out.split(/\r?\n/)) {
      const rel = toPosixPath(line.trim()).replace(/^\.\//, "")
      if (rel && isEnvSecretFile(rel) && fs.existsSync(path.join(root, rel))) {
        tracked.add(rel)
      }
    }
  } catch {
    // Ignore git errors
  }
  return tracked
}

export function collectWorkspaceFiles(
  workspaceRoot: string,
  maxFiles = 500,
  maxFileSizeBytes = MAX_SCAN_FILE_BYTES,
): string[] {
  const root = path.resolve(workspaceRoot)
  const gitignore = loadGitignoreMatcher(root)
  const committedEnv = collectCommittedEnvFiles(root)
  const results: string[] = []
  const seen = new Set<string>()

  const addFile = (rel: string) => {
    if (seen.has(rel) || results.length >= maxFiles) return
    seen.add(rel)
    results.push(rel)
  }

  for (const envRel of committedEnv) {
    addFile(envRel)
  }

  const walk = (dir: string) => {
    if (results.length >= maxFiles) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) return
      const full = path.join(dir, entry.name)
      const rel = toPosixPath(path.relative(root, full)).replace(/^\.\//, "")
      if (shouldIgnoreFile(rel)) continue
      const isDir = entry.isDirectory()
      if (!committedEnv.has(rel) && gitignore.isIgnored(rel, isDir)) continue
      if (isDir) {
        walk(full)
      } else if (entry.isFile()) {
        try {
          const stat = fs.statSync(full)
          if (stat.size <= maxFileSizeBytes) addFile(rel)
        } catch {
          // Skip unreadable files
        }
      }
    }
  }
  walk(root)
  return results
}

export function collectChangedFiles(workspaceRoot: string, explicitFiles?: readonly string[]): string[] {
  const root = path.resolve(workspaceRoot)
  if (explicitFiles && explicitFiles.length > 0) {
    return Array.from(
      new Set(
        explicitFiles
          .map((file) => toPosixPath(path.isAbsolute(file) ? path.relative(root, file) : file).replace(/^\.\//, ""))
          .filter((file) => file && !shouldIgnoreFile(file)),
      ),
    )
  }
  const tracked = consumeModifiedFiles(root)
  const gitChanged = collectGitChangedFiles(root)
  return Array.from(new Set([...tracked, ...gitChanged]))
}

export function buildCompactDiff(workspaceRoot: string, files: readonly string[], maxChars = 12_000): string {
  const root = path.resolve(workspaceRoot)
  if (fs.existsSync(path.join(root, ".git"))) {
    try {
      const diff = execFileSync("git", ["diff", "--unified=2", "--", ...files], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000,
      })
      if (diff.trim()) return diff.slice(0, maxChars)
    } catch {
      // Fall back to file excerpts.
    }
  }
  const parts: string[] = []
  let total = 0
  for (const rel of files) {
    try {
      const content = fs.readFileSync(path.join(root, rel), "utf8")
      const chunk = `--- ${rel}\n${content.slice(0, 2000)}\n`
      if (total + chunk.length > maxChars) break
      parts.push(chunk)
      total += chunk.length
    } catch {
      // Skip unreadable files.
    }
  }
  return parts.join("\n")
}

export function buildDeepAuditPrompt(diff: string): string {
  return [
    "You are MitsuCode Sec-Audit. Analyze the following code diff for logical and AppSec vulnerabilities",
    "(IDOR, broken authorization/auth checks, missing input validation, race conditions, business logic flaws, injection).",
    "Return ONLY a valid JSON array of findings (no markdown fences, no prose). Each element must match:",
    '{"severity":"CRITICAL|HIGH|MEDIUM|LOW","category":"OWASP category","ruleId":"SHORT_ID","title":"...","file":"relative/path","lineStart":1,"lineEnd":1,"snippet":"...","description":"...","recommendation":"..."}',
    "Return [] if no issues are found.",
    "",
    diff,
  ].join("\n")
}

export function parseDeepAuditFindings(raw: string): Finding[] {
  const now = new Date().toISOString()
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
  const start = cleaned.indexOf("[")
  const end = cleaned.lastIndexOf("]")
  if (start === -1 || end === -1 || end <= start) return []
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as Array<Record<string, unknown>>
    if (!Array.isArray(parsed)) return []
    const validSev = new Set<FindingSeverity>(["CRITICAL", "HIGH", "MEDIUM", "LOW"])
    return parsed
      .filter((item) => item && typeof item.file === "string" && typeof item.title === "string")
      .map((item) => {
        const severity = validSev.has(item.severity as FindingSeverity) ? (item.severity as FindingSeverity) : "MEDIUM"
        const file = toPosixPath(String(item.file)).replace(/^\.\//, "")
        const ruleId = typeof item.ruleId === "string" && item.ruleId ? item.ruleId : "SEC_AUDIT_LOGIC"
        const snippet = typeof item.snippet === "string" ? item.snippet.slice(0, 200) : ""
        const lineStart = typeof item.lineStart === "number" && item.lineStart > 0 ? Math.floor(item.lineStart) : 1
        const lineEnd =
          typeof item.lineEnd === "number" && item.lineEnd >= lineStart ? Math.floor(item.lineEnd) : lineStart
        return {
          id: createFindingId(file, ruleId, snippet || `${lineStart}:${String(item.title)}`),
          severity,
          category: typeof item.category === "string" ? item.category : "AppSec / Logic",
          ruleId,
          title: String(item.title),
          file,
          lineStart,
          lineEnd,
          snippet,
          description: typeof item.description === "string" ? item.description : String(item.title),
          recommendation:
            typeof item.recommendation === "string" ? item.recommendation : "Review and harden this code path.",
          status: "OPEN",
          source: "sec-audit",
          createdAt: now,
          updatedAt: now,
        } satisfies Finding
      })
  } catch {
    return []
  }
}

export function formatAutoAuditMessage(scannedCount: number, summary: OpenFindingsSummary, label = "Auto-Audit"): string {
  if (summary.total === 0) {
    return `[${label}] Clean — 0 issues across ${scannedCount} file(s) [LOCAL · 0 tokens].`
  }
  const parts: string[] = []
  if (summary.critical > 0) parts.push(`${summary.critical} CRITICAL`)
  if (summary.high > 0) parts.push(`${summary.high} HIGH`)
  if (summary.medium > 0) parts.push(`${summary.medium} MED`)
  if (summary.low > 0) parts.push(`${summary.low} LOW`)
  return `[${label}] Found: ${parts.join(", ")} across ${scannedCount} file(s) [LOCAL · 0 tokens] — press ctrl+f or run /findings.`
}

export async function runLocalProjectScan(
  workspaceRoot: string,
  options?: { readonly maxFiles?: number; readonly maxFileSizeBytes?: number },
): Promise<AutoAuditReport> {
  const root = path.resolve(workspaceRoot)
  scanningByWorkspace.set(root, true)
  notify()

  try {
    const gitignore = loadGitignoreMatcher(root)
    const committedEnvFiles = collectCommittedEnvFiles(root)
    const files = collectWorkspaceFiles(root, options?.maxFiles ?? 500, options?.maxFileSizeBytes ?? MAX_SCAN_FILE_BYTES)
    const staticFindings = scanFiles(root, files, {
      gitignore,
      maxFileSizeBytes: options?.maxFileSizeBytes ?? MAX_SCAN_FILE_BYTES,
      committedEnvFiles,
    })
    const merged = mergeScanResults(root, files, staticFindings, "static")
    const summary = getOpenSummary(merged.findings)
    const message = formatAutoAuditMessage(files.length, summary, "LOCAL Scan")
    return {
      scannedFiles: files,
      summary,
      newFindings: merged.newlyOpened,
      resolvedFindings: merged.resolved,
      message,
    }
  } finally {
    scanningByWorkspace.set(root, false)
    notify()
  }
}

export async function runAutoAudit(
  workspaceRoot: string,
  options?: {
    readonly files?: readonly string[]
    readonly deep?: boolean
    readonly deepAuditor?: (prompt: string) => Promise<string>
  },
): Promise<AutoAuditReport> {
  const root = path.resolve(workspaceRoot)
  scanningByWorkspace.set(root, true)
  notify()

  try {
    const config = getAutoAuditConfig(root)
    const gitignore = loadGitignoreMatcher(root)
    const committedEnvFiles = collectCommittedEnvFiles(root)
    const files = collectChangedFiles(root, options?.files)
    const staticFindings = scanFiles(root, files, { gitignore, committedEnvFiles })
    const mergedStatic = mergeScanResults(root, files, staticFindings, "static")

    let finalFindings = mergedStatic.findings
    let newlyOpened = [...mergedStatic.newlyOpened]
    let resolved = [...mergedStatic.resolved]

    const shouldDeep = options?.deep ?? config.deepAudit
    if (shouldDeep && options?.deepAuditor && files.length > 0) {
      const diff = buildCompactDiff(root, files)
      if (diff.trim()) {
        const raw = await options.deepAuditor(buildDeepAuditPrompt(diff))
        const deepFindings = parseDeepAuditFindings(raw)
        const mergedDeep = mergeScanResults(root, files, deepFindings, "sec-audit")
        finalFindings = mergedDeep.findings
        newlyOpened = [...newlyOpened, ...mergedDeep.newlyOpened]
        resolved = [...resolved, ...mergedDeep.resolved]
      }
    }

    const summary = getOpenSummary(finalFindings)
    const message = formatAutoAuditMessage(files.length, summary)
    return {
      scannedFiles: files,
      summary,
      newFindings: newlyOpened,
      resolvedFindings: resolved,
      message,
    }
  } finally {
    scanningByWorkspace.set(root, false)
    notify()
  }
}
