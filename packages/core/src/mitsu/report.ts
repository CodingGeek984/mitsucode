import fs from "fs"
import path from "path"
import { getGuardMode, type GuardMode } from "./guardrails.js"
import { getScopeConfig, type ScopeConfig } from "./scope.js"
import { loadFindings } from "./findings-store.js"
import { maskSecret, type Finding, type FindingSeverity, type FindingSource } from "./scanner.js"

export type ReportVerdict = "PASS" | "NEEDS HARDENING" | "CRITICAL RISK"
export type ReportFormat = "md" | "json"

export interface SeverityBreakdownRow {
  readonly severity: FindingSeverity
  readonly open: number
  readonly fixed: number
  readonly ignored: number
}

export interface RuntimeLogSummary {
  readonly guardBlocked: number
  readonly guardWarned: number
  readonly scopeBlocked: number
  readonly scopeUnlockedOutside: number
  readonly recentEvents: readonly string[]
}

export interface SecurityAuditReportData {
  readonly projectName: string
  readonly workspaceRoot: string
  readonly generatedAt: string
  readonly guardMode: GuardMode
  readonly scopeConfig: ScopeConfig
  readonly verdict: ReportVerdict
  readonly summaryTable: readonly SeverityBreakdownRow[]
  readonly openFindings: readonly Finding[]
  readonly remediatedFindings: readonly Finding[]
  readonly ignoredFindings: readonly Finding[]
  readonly runtimeEvents: RuntimeLogSummary
}

export interface ExportedReport {
  readonly format: ReportFormat
  readonly filePath: string
  readonly data: SecurityAuditReportData
  readonly summary: string
}

const SEVERITIES: readonly FindingSeverity[] = ["CRITICAL", "HIGH", "MEDIUM", "LOW"]

export function formatFindingSourceTag(source: FindingSource): string {
  if (source === "static") return "[LOCAL]"
  if (source === "deps") return "[DEPS]"
  if (source === "docker") return "[DOCKER]"
  if (source === "probe") return "[PROBE]"
  if (source === "asset") return "[OSINT]"
  if (source === "web") return "[PENTEST]"
  if (source === "tool") return "[TOOL]"
  return "[AI]"
}

export function calculateRiskScore(openFindings: readonly Finding[]): {
  readonly score: number
  readonly rating: "LOW" | "MODERATE" | "HIGH" | "CRITICAL"
} {
  let score = 0
  for (const item of openFindings) {
    if (item.severity === "CRITICAL") score += 25
    else if (item.severity === "HIGH") score += 12
    else if (item.severity === "MEDIUM") score += 5
    else score += 1
  }
  const capped = Math.min(100, score)
  const rating =
    capped >= 50 ? "CRITICAL" : capped >= 25 ? "HIGH" : capped >= 10 ? "MODERATE" : "LOW"
  return { score: capped, rating }
}

function formatTimestampForFilename(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`
}

function readLogLines(filePath: string): string[] {
  try {
    if (!fs.existsSync(filePath)) return []
    return fs
      .readFileSync(filePath, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

export function collectRuntimeEvents(workspaceRoot: string): RuntimeLogSummary {
  const root = path.resolve(workspaceRoot)
  const guardLines = readLogLines(path.join(root, ".mitsucode", "guard.log"))
  const scopeLines = readLogLines(path.join(root, ".mitsucode", "scope.log"))

  let guardBlocked = 0
  let guardWarned = 0
  for (const line of guardLines) {
    if (line.includes("[BLOCKED]")) guardBlocked++
    else if (line.includes("[WARN_PROMPT]")) guardWarned++
  }

  let scopeBlocked = 0
  let scopeUnlockedOutside = 0
  for (const line of scopeLines) {
    if (line.includes("[BLOCKED]")) scopeBlocked++
    else if (line.includes("UNLOCKED_OUTSIDE_WORKSPACE")) scopeUnlockedOutside++
  }

  const recentEvents = [
    ...guardLines.slice(-10).map((line) => `[guard] ${line}`),
    ...scopeLines.slice(-10).map((line) => `[scope] ${line}`),
  ].slice(-15)

  return {
    guardBlocked,
    guardWarned,
    scopeBlocked,
    scopeUnlockedOutside,
    recentEvents,
  }
}

export function collectSecurityAuditReport(workspaceRoot: string, now = new Date()): SecurityAuditReportData {
  const root = path.resolve(workspaceRoot)
  const findings = loadFindings(root).map((item) => ({
    ...item,
    snippet: maskSecret(item.snippet),
  }))
  const scopeConfig = getScopeConfig(root)
  const guardMode = getGuardMode(root)
  const runtimeEvents = collectRuntimeEvents(root)

  const summaryTable: SeverityBreakdownRow[] = SEVERITIES.map((severity) => {
    let open = 0
    let fixed = 0
    let ignored = 0
    for (const item of findings) {
      if (item.severity !== severity) continue
      if (item.status === "OPEN") open++
      else if (item.status === "FIXED") fixed++
      else ignored++
    }
    return { severity, open, fixed, ignored }
  })

  const openFindings = findings.filter((item) => item.status === "OPEN")
  const remediatedFindings = findings.filter((item) => item.status === "FIXED")
  const ignoredFindings = findings.filter((item) => item.status === "IGNORED")

  const hasCritical = openFindings.some((item) => item.severity === "CRITICAL")
  const verdict: ReportVerdict = hasCritical
    ? "CRITICAL RISK"
    : openFindings.length > 0
      ? "NEEDS HARDENING"
      : "PASS"

  return {
    projectName: path.basename(root),
    workspaceRoot: root,
    generatedAt: now.toISOString(),
    guardMode,
    scopeConfig,
    verdict,
    summaryTable,
    openFindings,
    remediatedFindings,
    ignoredFindings,
    runtimeEvents,
  }
}

export function renderMarkdownReport(
  data: SecurityAuditReportData,
  auditStateSection?: string,
): string {
  const risk = calculateRiskScore(data.openFindings)
  const lines: string[] = [
    "# MitsuCode Security Audit Report",
    "",
    `- **Project**: \`${data.projectName}\` (\`${data.workspaceRoot}\`)`,
    `- **Date**: ${data.generatedAt}`,
    `- **Scope Mode**: \`${data.scopeConfig.mode}\``,
    `- **Guard Mode**: \`${data.guardMode}\``,
    `- **Risk Score**: **${risk.score}/100 (${risk.rating})**`,
    "",
    "## Executive Summary",
    "",
    `**Overall Verdict**: **${data.verdict}**`,
    "",
    "| Severity | Open | Fixed | Ignored |",
    "| --- | ---: | ---: | ---: |",
    ...data.summaryTable.map((row) => `| ${row.severity} | ${row.open} | ${row.fixed} | ${row.ignored} |`),
    "",
    "### Findings by Scanner Source",
    "",
    "| Source | Open | Fixed | Ignored |",
    "| --- | ---: | ---: | ---: |",
    ...(["asset", "web", "static", "deps", "docker", "probe", "tool", "sec-audit"] as const).map((source) => {
      const open = data.openFindings.filter((f) => f.source === source).length
      const fixed = data.remediatedFindings.filter((f) => f.source === source).length
      const ignored = data.ignoredFindings.filter((f) => f.source === source).length
      return `| ${formatFindingSourceTag(source)} | ${open} | ${fixed} | ${ignored} |`
    }),
    "",
    "## Open Vulnerabilities",
    "",
  ]

  if (data.openFindings.length === 0) {
    lines.push("No open vulnerabilities detected.", "")
  } else {
    for (const item of data.openFindings) {
      const lineRange = item.lineEnd !== item.lineStart ? `${item.lineStart}-${item.lineEnd}` : `${item.lineStart}`
      lines.push(
        `### [${item.severity}] ${formatFindingSourceTag(item.source)} ${item.title}`,
        "",
        `- **File / Target**: \`${item.file}:${lineRange}\``,
        `- **Category**: ${item.category}`,
        `- **Rule**: \`${item.ruleId}\` (${formatFindingSourceTag(item.source)})`,
        `- **Snippet**:`,
        "```",
        item.snippet,
        "```",
      )
      if (item.reproCommand) {
        lines.push(`- **Manual Verification**: \`${item.reproCommand}\``)
      }
      lines.push(
        `- **Risk**: ${item.description}`,
        `- **Remediation Steps**: ${item.recommendation}`,
        "",
      )
    }
  }

  lines.push("## Prioritized Remediation Plan", "")
  if (data.openFindings.length === 0) {
    lines.push("All checks passed. Maintain pre-commit secret scanning and periodic dependency audits.", "")
  } else {
    const priorityOrder = [...data.openFindings].slice(0, 10)
    priorityOrder.forEach((item, idx) => {
      lines.push(
        `${idx + 1}. **[${item.severity}] ${formatFindingSourceTag(item.source)}** \`${item.ruleId}\` (${item.file}) — ${item.recommendation}`,
      )
    })
    lines.push("")
  }

  if (auditStateSection) {
    lines.push(auditStateSection, "")
  }

  lines.push("## Remediated Issues", "")
  if (data.remediatedFindings.length === 0) {
    lines.push("No remediated (FIXED) issues recorded yet.", "")
  } else {
    for (const item of data.remediatedFindings) {
      lines.push(`- **[${item.severity}]** \`${item.ruleId}\` — ${item.title} (\`${item.file}:${item.lineStart}\`)`)
    }
    lines.push("")
  }

  lines.push("## Runtime Security Events", "")
  lines.push(
    `- **Guardrails Blocked (DANGER)**: ${data.runtimeEvents.guardBlocked}`,
    `- **Guardrails Warnings (WARN)**: ${data.runtimeEvents.guardWarned}`,
    `- **Scope Lock Blocked**: ${data.runtimeEvents.scopeBlocked}`,
    `- **Scope Out-of-Workspace (UNLOCKED)**: ${data.runtimeEvents.scopeUnlockedOutside}`,
    "",
  )
  if (data.runtimeEvents.recentEvents.length > 0) {
    lines.push("### Recent Events", "", "```")
    lines.push(...data.runtimeEvents.recentEvents)
    lines.push("```", "")
  }

  return lines.join("\n")
}

export function exportSecurityReport(
  workspaceRoot: string,
  format: ReportFormat = "md",
  now = new Date(),
): ExportedReport {
  const root = path.resolve(workspaceRoot)
  const data = collectSecurityAuditReport(root, now)
  const reportsDir = path.join(root, ".mitsucode", "reports")
  fs.mkdirSync(reportsDir, { recursive: true })

  const stamp = formatTimestampForFilename(now)
  const ext = format === "json" ? "json" : "md"
  const filePath = path.join(reportsDir, `mitsucode-report-${stamp}.${ext}`)

  if (format === "json") {
    fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8")
  } else {
    fs.writeFileSync(filePath, renderMarkdownReport(data), "utf8")
  }

  const relPath = path.relative(root, filePath).replace(/\\/g, "/")
  const summary = `Verdict: ${data.verdict} · Open: ${data.openFindings.length} · Fixed: ${data.remediatedFindings.length} · Saved: ${relPath}`
  return { format, filePath, data, summary }
}

export const SECURITY_AUDIT_MD_FILENAME = "SECURITY_AUDIT.md"

/**
 * Exports all current findings ([OSINT], [PENTEST], [LOCAL], [DEPS], [DOCKER], [PROBE], [TOOL], [AI])
 * and optional Engagement State into `<workspaceRoot>/SECURITY_AUDIT.md` for `/audit-report`.
 */
export function exportAuditReportMd(
  workspaceRoot: string,
  now = new Date(),
  auditStateSection?: string,
): ExportedReport {
  const root = path.resolve(workspaceRoot)
  const data = collectSecurityAuditReport(root, now)
  const filePath = path.join(root, SECURITY_AUDIT_MD_FILENAME)
  fs.writeFileSync(filePath, renderMarkdownReport(data, auditStateSection), "utf8")
  const summary = `Verdict: ${data.verdict} · Open: ${data.openFindings.length} · Fixed: ${data.remediatedFindings.length} · Saved: ${SECURITY_AUDIT_MD_FILENAME}`
  return { format: "md", filePath, data, summary }
}
