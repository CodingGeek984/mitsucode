import { upsertAuditHost, upsertAuditVuln, type AuditPortRecord, type AuditState } from "./audit-state.js"
import { mergeScanResults } from "./findings-store.js"
import { createFindingId, type Finding, type FindingSeverity } from "./scanner.js"

export interface ParsedNmapHost {
  readonly host: string
  readonly ip?: string
  readonly os?: string
  readonly ports: AuditPortRecord[]
}

export interface RiskSuggestion {
  readonly priority: number
  readonly severity: FindingSeverity
  readonly target: string
  readonly title: string
  readonly nextStep: string
}

function normalizeSeverity(raw?: string): FindingSeverity {
  const upper = (raw ?? "").trim().toUpperCase()
  if (upper === "CRITICAL") return "CRITICAL"
  if (upper === "HIGH") return "HIGH"
  if (upper === "MEDIUM") return "MEDIUM"
  return "LOW"
}

/**
 * Parses standard nmap text output into structured host/port records and persists into Engagement State.
 */
export function nmap_parse(
  output: string,
  options?: { readonly auditName?: string; readonly auditsDir?: string },
): ParsedNmapHost[] {
  const hosts: ParsedNmapHost[] = []
  let current: { host: string; ip?: string; os?: string; ports: AuditPortRecord[] } | undefined

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    const reportMatch = /^Nmap scan report for\s+(.+)$/i.exec(line)
    if (reportMatch) {
      if (current) hosts.push(current)
      const spec = reportMatch[1]!.trim()
      const paren = /^([^\s(]+)\s+\(([^)]+)\)$/.exec(spec)
      current = {
        host: paren ? paren[1]! : spec,
        ip: paren ? paren[2]! : undefined,
        ports: [],
      }
      continue
    }

    const osMatch = /^(?:OS details|Running):\s*(.+)$/i.exec(line)
    if (osMatch && current) {
      current.os = osMatch[1]!.trim()
      continue
    }

    const portMatch = /^(\d+)\/(tcp|udp)\s+(open|filtered|open\|filtered)\s+([^\s]+)(?:\s+(.+))?$/i.exec(line)
    if (portMatch) {
      if (!current) current = { host: "unknown", ports: [] }
      current.ports.push({
        port: Number(portMatch[1]!),
        protocol: portMatch[2]!.toLowerCase() === "udp" ? "udp" : "tcp",
        state: portMatch[3]!.toLowerCase(),
        service: portMatch[4]!,
        version: portMatch[5]?.trim(),
      })
    }
  }
  if (current) hosts.push(current)

  for (const h of hosts) {
    upsertAuditHost(h, options?.auditName, options?.auditsDir)
  }
  return hosts
}

/**
 * Parses nuclei JSONL or CLI text output into Findings ([TOOL]) and Engagement State vulnerabilities.
 */
export function nuclei_parse(
  output: string,
  options?: { readonly workspaceRoot?: string; readonly auditName?: string; readonly auditsDir?: string },
): Finding[] {
  const now = new Date().toISOString()
  const findings: Finding[] = []
  const targets = new Set<string>()

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue

    // JSONL format
    if (line.startsWith("{")) {
      try {
        const obj = JSON.parse(line) as {
          "template-id"?: string
          info?: { name?: string; severity?: string; description?: string; remediation?: string }
          host?: string
          "matched-at"?: string
        }
        const host = obj["matched-at"] ?? obj.host ?? "unknown"
        const severity = normalizeSeverity(obj.info?.severity)
        const ruleId = `NUCLEI_${(obj["template-id"] ?? "MATCH").toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`
        const title = obj.info?.name ?? obj["template-id"] ?? "Nuclei finding"
        targets.add(host)
        findings.push({
          id: createFindingId(host, ruleId, line.slice(0, 120)),
          severity,
          category: "Diagnostic Tool (Nuclei)",
          ruleId,
          title,
          file: host,
          lineStart: 1,
          lineEnd: 1,
          snippet: `[nuclei] ${obj["template-id"] ?? "template"} matched at ${host}`,
          description: obj.info?.description ?? `Nuclei template ${obj["template-id"] ?? ""} matched ${host}.`,
          recommendation: obj.info?.remediation ?? "Verify and remediate the reported misconfiguration or vulnerable component.",
          status: "OPEN",
          source: "tool",
          createdAt: now,
          updatedAt: now,
        })
        upsertAuditVuln(
          { host, title, severity, status: "suspected", evidence: line.slice(0, 240) },
          options?.auditName,
          options?.auditsDir,
        )
        continue
      } catch {
        // fall through to text regex
      }
    }

    // Text format: [template-id] [http] [high] https://target/path
    const textMatch = /^\[([^\]]+)\]\s+\[([^\]]+)\]\s+\[([^\]]+)\]\s+(\S+)(?:\s+(.*))?$/.exec(line)
    if (textMatch) {
      const templateId = textMatch[1]!
      const proto = textMatch[2]!
      const severity = normalizeSeverity(textMatch[3]!)
      const host = textMatch[4]!
      const extra = textMatch[5]?.trim()
      const ruleId = `NUCLEI_${templateId.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`
      targets.add(host)
      findings.push({
        id: createFindingId(host, ruleId, line),
        severity,
        category: `Diagnostic Tool (Nuclei/${proto})`,
        ruleId,
        title: `Nuclei match: ${templateId}`,
        file: host,
        lineStart: 1,
        lineEnd: 1,
        snippet: extra ? `${templateId} (${proto}) -> ${extra}` : line,
        description: `Nuclei reported [${severity}] ${templateId} on ${host}.`,
        recommendation: "Review the matched endpoint and apply the recommended security patch or configuration fix.",
        status: "OPEN",
        source: "tool",
        createdAt: now,
        updatedAt: now,
      })
      upsertAuditVuln(
        { host, service: proto, title: `Nuclei: ${templateId}`, severity, status: "suspected", evidence: line },
        options?.auditName,
        options?.auditsDir,
      )
    }
  }

  if (options?.workspaceRoot && findings.length > 0) {
    mergeScanResults(options.workspaceRoot, [...targets], findings, "tool")
  }
  return findings
}

/**
 * Parses ffuf JSON or text output into discovered endpoint findings.
 */
export function ffuf_parse(
  output: string,
  options?: { readonly workspaceRoot?: string; readonly auditName?: string; readonly auditsDir?: string },
): Finding[] {
  const now = new Date().toISOString()
  const findings: Finding[] = []
  const targets = new Set<string>()
  const trimmed = output.trim()

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as {
        results?: Array<{ url?: string; status?: number; length?: number; input?: { FUZZ?: string } }>
      }
      for (const r of parsed.results ?? []) {
        if (!r.url) continue
        const isSensitive = /\.(?:env|git|bak|sql|zip|config)|admin|debug|actuator|swagger/i.test(r.url)
        const severity: FindingSeverity = isSensitive ? "HIGH" : "LOW"
        targets.add(r.url)
        findings.push({
          id: createFindingId(r.url, "FFUF_DISCOVERED_PATH", `${r.status ?? 200}:${r.length ?? 0}`),
          severity,
          category: "Diagnostic Tool (ffuf)",
          ruleId: "FFUF_DISCOVERED_PATH",
          title: `Discovered endpoint (HTTP ${r.status ?? 200}): ${r.url}`,
          file: r.url,
          lineStart: 1,
          lineEnd: 1,
          snippet: `HTTP ${r.status ?? 200} · size=${r.length ?? 0} · path=${r.input?.FUZZ ?? r.url}`,
          description: `Directory/endpoint discovery identified accessible path ${r.url}.`,
          recommendation: "Verify whether this endpoint should be publicly exposed; restrict access if internal.",
          status: "OPEN",
          source: "tool",
          createdAt: now,
          updatedAt: now,
        })
        if (isSensitive) {
          upsertAuditVuln(
            { host: r.url, service: "http", title: `Exposed path: ${r.url}`, severity, status: "suspected" },
            options?.auditName,
            options?.auditsDir,
          )
        }
      }
    } catch {
      // fall through
    }
  } else {
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const match = /^([^\s]+)\s+\[Status:\s*(\d+),\s*Size:\s*(\d+)/i.exec(rawLine.trim())
      if (!match) continue
      const pathPart = match[1]!
      const status = Number(match[2]!)
      const size = Number(match[3]!)
      const isSensitive = /\.(?:env|git|bak|sql|zip)|admin|debug|actuator|swagger/i.test(pathPart)
      const severity: FindingSeverity = isSensitive ? "HIGH" : "LOW"
      targets.add(pathPart)
      findings.push({
        id: createFindingId(pathPart, "FFUF_DISCOVERED_PATH", `${status}:${size}`),
        severity,
        category: "Diagnostic Tool (ffuf)",
        ruleId: "FFUF_DISCOVERED_PATH",
        title: `Discovered endpoint (HTTP ${status}): ${pathPart}`,
        file: pathPart,
        lineStart: 1,
        lineEnd: 1,
        snippet: rawLine.trim(),
        description: `Endpoint discovery found ${pathPart} (HTTP ${status}, ${size} bytes).`,
        recommendation: "Confirm intended visibility and disable exposure of sensitive paths.",
        status: "OPEN",
        source: "tool",
        createdAt: now,
        updatedAt: now,
      })
    }
  }

  if (options?.workspaceRoot && findings.length > 0) {
    mergeScanResults(options.workspaceRoot, [...targets], findings, "tool")
  }
  return findings
}

/**
 * Parses sqlmap output text into structured Engagement State vulnerabilities & [TOOL] findings.
 */
export function sqlmap_parse(
  output: string,
  options?: { readonly workspaceRoot?: string; readonly target?: string; readonly auditName?: string; readonly auditsDir?: string },
): Finding[] {
  const now = new Date().toISOString()
  const findings: Finding[] = []
  const target = options?.target ?? (/testing URL '([^']+)'/i.exec(output)?.[1] ?? "unknown-target")
  const paramMatches = [...output.matchAll(/Parameter:\s*([^\s(]+)\s*\(([^)]+)\)/gi)]
  const dbms = /back-end DBMS:\s*(.+)/i.exec(output)?.[1]?.trim()

  for (const m of paramMatches) {
    const param = m[1]!
    const location = m[2]!
    const title = `SQL Injection reported on parameter "${param}" (${location})`
    findings.push({
      id: createFindingId(target, "SQLMAP_INJECTION", `${param}:${location}`),
      severity: "CRITICAL",
      category: "A03:2021 Injection (SQLi)",
      ruleId: "SQLMAP_INJECTION",
      title,
      file: target,
      lineStart: 1,
      lineEnd: 1,
      snippet: `Parameter: ${param} (${location})${dbms ? ` · DBMS: ${dbms}` : ""}`,
      description: `Tool output indicates SQL injection on parameter "${param}" (${location}).`,
      recommendation: "Replace dynamic SQL string building with parameterized queries / prepared statements immediately.",
      status: "OPEN",
      source: "tool",
      createdAt: now,
      updatedAt: now,
    })
    upsertAuditVuln(
      {
        host: target,
        service: dbms ?? "database",
        title,
        severity: "CRITICAL",
        status: "confirmed",
        evidence: `Parameter ${param} (${location})`,
      },
      options?.auditName,
      options?.auditsDir,
    )
  }

  if (options?.workspaceRoot && findings.length > 0) {
    mergeScanResults(options.workspaceRoot, [target], findings, "tool")
  }
  return findings
}

const SEV_WEIGHT: Record<FindingSeverity, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
}

/**
 * Deterministic local attack-path analyzer: prioritizes verification and remediation steps
 * based on Engagement State hosts/ports/vulns and open findings.
 */
export function attack_path_suggest(state: AuditState, openFindings: readonly Finding[] = []): RiskSuggestion[] {
  const suggestions: RiskSuggestion[] = []

  for (const v of state.vulns) {
    if (v.status === "resolved") continue
    suggestions.push({
      priority: SEV_WEIGHT[v.severity] * 10 + (v.status === "confirmed" ? 5 : 2),
      severity: v.severity,
      target: v.host,
      title: `${v.title} [${v.status}]`,
      nextStep:
        v.status === "suspected"
          ? "Run `exploiter` subagent in /scope to verify PoC or dismiss, then review with `critic`."
          : "Develop regression/PoC test with `exploit-dev`, patch root cause, and re-verify.",
    })
  }

  for (const h of state.hosts) {
    for (const p of h.ports) {
      if (p.state !== "open") continue
      const svc = (p.service ?? "").toLowerCase()
      if ([23, 21, 445, 3389, 6379, 27017, 9200, 2375].includes(p.port) || /telnet|docker|redis|mongo|elastic/.test(svc)) {
        suggestions.push({
          priority: 35,
          severity: "HIGH",
          target: `${h.host}:${p.port}`,
          title: `High-risk exposed service ${p.service ?? p.port}/${p.protocol}${p.version ? ` (${p.version})` : ""}`,
          nextStep: "Verify authentication & firewall restrictions; restrict service to private interface/VPN.",
        })
      } else if ([80, 443, 8080, 8443].includes(p.port) || /http/.test(svc)) {
        suggestions.push({
          priority: 20,
          severity: "MEDIUM",
          target: `${h.host}:${p.port}`,
          title: `Exposed HTTP/API surface on ${h.host}:${p.port}`,
          nextStep: `Run /pentest against http${p.port === 443 || p.port === 8443 ? "s" : ""}://${h.host}:${p.port} (once in /scope).`,
        })
      }
    }
  }

  for (const f of openFindings) {
    if (f.status !== "OPEN") continue
    if (f.severity === "CRITICAL" || f.severity === "HIGH") {
      suggestions.push({
        priority: SEV_WEIGHT[f.severity] * 10,
        severity: f.severity,
        target: f.file,
        title: `[${f.ruleId}] ${f.title}`,
        nextStep: f.recommendation,
      })
    }
  }

  return suggestions.sort((a, b) => b.priority - a.priority).slice(0, 15)
}

/** @deprecated Use `attack_path_suggest`. Kept as silent alias for backward compatibility. */
export const risk_graph_suggest = attack_path_suggest
