import fs from "fs"
import path from "path"
import { toPosixPath, type Finding, type FindingSeverity, type FindingSource, type FindingStatus } from "./scanner.js"

export type FindingsFilter = "OPEN" | "CRIT+HIGH" | "ALL"

export interface OpenFindingsSummary {
  readonly total: number
  readonly critical: number
  readonly high: number
  readonly medium: number
  readonly low: number
}

const STATUS_ORDER: Record<FindingStatus, number> = {
  OPEN: 0,
  FIXED: 1,
  IGNORED: 2,
}

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
}

const listeners = new Set<() => void>()

export function findingsStorePath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "findings.json")
}

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const statusDiff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status]
    if (statusDiff !== 0) return statusDiff
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    if (sevDiff !== 0) return sevDiff
    const fileDiff = a.file.localeCompare(b.file)
    if (fileDiff !== 0) return fileDiff
    return a.lineStart - b.lineStart
  })
}

export function filterFindings(findings: readonly Finding[], filter: FindingsFilter): Finding[] {
  const sorted = sortFindings(findings)
  if (filter === "ALL") return sorted
  if (filter === "CRIT+HIGH") {
    return sorted.filter((item) => item.status === "OPEN" && (item.severity === "CRITICAL" || item.severity === "HIGH"))
  }
  return sorted.filter((item) => item.status === "OPEN")
}

export function getOpenSummary(findings: readonly Finding[]): OpenFindingsSummary {
  let critical = 0
  let high = 0
  let medium = 0
  let low = 0
  for (const item of findings) {
    if (item.status !== "OPEN") continue
    if (item.severity === "CRITICAL") critical++
    else if (item.severity === "HIGH") high++
    else if (item.severity === "MEDIUM") medium++
    else low++
  }
  return {
    total: critical + high + medium + low,
    critical,
    high,
    medium,
    low,
  }
}

export function loadFindings(workspaceRoot: string): Finding[] {
  const file = findingsStorePath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return []
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    if (!Array.isArray(parsed)) return []
    return sortFindings(parsed as Finding[])
  } catch {
    return []
  }
}

export function saveFindings(workspaceRoot: string, findings: readonly Finding[]): Finding[] {
  const sorted = sortFindings(findings)
  const root = path.resolve(workspaceRoot)
  const dir = path.join(root, ".mitsucode")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(findingsStorePath(root), `${JSON.stringify(sorted, null, 2)}\n`, "utf8")
  for (const listener of listeners) listener()
  return sorted
}

export function mergeScanResults(
  workspaceRoot: string,
  scannedFiles: readonly string[],
  incoming: readonly Finding[],
  source: FindingSource = "static",
): {
  readonly findings: Finding[]
  readonly open: Finding[]
  readonly newlyOpened: Finding[]
  readonly resolved: Finding[]
} {
  const now = new Date().toISOString()
  const root = path.resolve(workspaceRoot)
  const normalizedScanned = new Set(
    scannedFiles.map((file) =>
      toPosixPath(path.isAbsolute(file) ? path.relative(root, file) : file).replace(/^\.\//, ""),
    ),
  )

  const existing = loadFindings(root)
  const byId = new Map<string, Finding>(existing.map((item) => [item.id, { ...item }]))
  const incomingIds = new Set<string>()
  const newlyOpened: Finding[] = []

  for (const item of incoming) {
    incomingIds.add(item.id)
    const prev = byId.get(item.id)
    if (!prev) {
      const created: Finding = { ...item, status: "OPEN", createdAt: item.createdAt || now, updatedAt: now }
      byId.set(item.id, created)
      newlyOpened.push(created)
      continue
    }
    // Never reset an IGNORED finding back to OPEN.
    if (prev.status === "IGNORED") {
      byId.set(item.id, {
        ...prev,
        lineStart: item.lineStart,
        lineEnd: item.lineEnd,
        snippet: item.snippet,
        updatedAt: now,
      })
      continue
    }
    // Re-open if previously FIXED and reproduced again; otherwise refresh metadata.
    const next: Finding = {
      ...prev,
      lineStart: item.lineStart,
      lineEnd: item.lineEnd,
      snippet: item.snippet,
      status: "OPEN",
      updatedAt: now,
    }
    if (prev.status === "FIXED") newlyOpened.push(next)
    byId.set(item.id, next)
  }

  const resolved: Finding[] = []
  for (const [id, item] of byId.entries()) {
    if (item.status !== "OPEN") continue
    if (item.source !== source) continue
    if (!normalizedScanned.has(item.file)) continue
    if (incomingIds.has(id)) continue
    const fixed: Finding = { ...item, status: "FIXED", updatedAt: now }
    byId.set(id, fixed)
    resolved.push(fixed)
  }

  const saved = saveFindings(root, Array.from(byId.values()))
  return {
    findings: saved,
    open: saved.filter((item) => item.status === "OPEN"),
    newlyOpened,
    resolved,
  }
}

export function updateFindingStatus(workspaceRoot: string, id: string, status: FindingStatus): Finding[] {
  const now = new Date().toISOString()
  const existing = loadFindings(workspaceRoot)
  const next = existing.map((item) => (item.id === id ? { ...item, status, updatedAt: now } : item))
  return saveFindings(workspaceRoot, next)
}

export function clearFixedFindings(workspaceRoot: string): Finding[] {
  const existing = loadFindings(workspaceRoot)
  const next = existing.filter((item) => item.status === "OPEN")
  return saveFindings(workspaceRoot, next)
}

export function subscribeFindings(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function buildHardeningPrompt(finding: Finding): string {
  return [
    `Harden and fix the following security finding in \`${finding.file}\` (lines ${finding.lineStart}-${finding.lineEnd}):`,
    "",
    `- **Severity**: ${finding.severity}`,
    `- **Rule**: ${finding.ruleId} (${finding.category})`,
    `- **Issue**: ${finding.title}`,
    `- **Risk**: ${finding.description}`,
    `- **Recommendation**: ${finding.recommendation}`,
    `- **Snippet**: \`${finding.snippet}\``,
    "",
    "Strict requirements:",
    "1. Apply the minimal, surgical security patch in the affected file without breaking existing functionality.",
    "2. Run the project's tests or linter/typecheck if available to verify no regressions.",
    "3. Re-check the patched file to confirm the vulnerability is completely eliminated.",
  ].join("\n")
}
