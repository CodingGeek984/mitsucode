import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { maskSecret, type FindingSeverity } from "./scanner.js"

export type AuditVulnStatus = "suspected" | "confirmed" | "resolved"
export type AuditCredType = "token" | "key" | "hash"
export type AuditCredStatus = "unverified" | "rotated" | "false_positive"

export interface AuditPortRecord {
  readonly port: number
  readonly protocol: "tcp" | "udp"
  readonly state: string
  readonly service?: string
  readonly version?: string
}

export interface AuditHostRecord {
  readonly host: string
  readonly ip?: string
  readonly os?: string
  readonly ports: AuditPortRecord[]
  readonly updatedAt: string
}

export interface AuditVulnRecord {
  readonly id: string
  readonly host: string
  readonly service?: string
  readonly title: string
  readonly severity: FindingSeverity
  status: AuditVulnStatus
  readonly evidence?: string
  readonly repro?: string
  readonly updatedAt: string
}

export interface AuditCredRecord {
  readonly id: string
  readonly type: AuditCredType
  readonly source: string
  readonly maskedValue: string
  status: AuditCredStatus
  readonly updatedAt: string
}

export interface AuditSessionNote {
  readonly id: string
  readonly scope: string
  readonly note: string
  readonly createdAt: string
}

export interface AuditState {
  readonly name: string
  readonly createdAt: string
  updatedAt: string
  hosts: AuditHostRecord[]
  vulns: AuditVulnRecord[]
  creds: AuditCredRecord[]
  sessions: AuditSessionNote[]
}

export type EngagementState = AuditState

export function resolveAuditsDir(overrideDir?: string): string {
  if (overrideDir) return path.resolve(overrideDir)
  const envDir = process.env.MITSUCODE_AUDITS_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  const xdgData = process.env.XDG_DATA_HOME?.trim()
  if (xdgData) return path.join(xdgData, "mitsucode", "audits")
  return path.join(os.homedir(), ".local", "share", "mitsucode", "audits")
}

export function sanitizeAuditName(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return clean || "default"
}

function auditFilePath(name: string, baseDir?: string): string {
  return path.join(resolveAuditsDir(baseDir), `${sanitizeAuditName(name)}.json`)
}

function activePointerPath(baseDir?: string): string {
  return path.join(resolveAuditsDir(baseDir), ".active")
}

export function getActiveAuditName(baseDir?: string): string {
  const ptr = activePointerPath(baseDir)
  try {
    if (fs.existsSync(ptr)) {
      const val = fs.readFileSync(ptr, "utf8").trim()
      if (val) return sanitizeAuditName(val)
    }
  } catch {
    // ignore
  }
  return "default"
}

export function setActiveAuditName(name: string, baseDir?: string): string {
  const clean = sanitizeAuditName(name)
  const dir = resolveAuditsDir(baseDir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(activePointerPath(baseDir), `${clean}\n`, "utf8")
  return clean
}

export function listAudits(baseDir?: string): string[] {
  const dir = resolveAuditsDir(baseDir)
  try {
    if (!fs.existsSync(dir)) return []
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("."))
      .map((f) => f.slice(0, -5))
      .sort()
  } catch {
    return []
  }
}

export function createEmptyAuditState(name: string): AuditState {
  const now = new Date().toISOString()
  return {
    name: sanitizeAuditName(name),
    createdAt: now,
    updatedAt: now,
    hosts: [],
    vulns: [],
    creds: [],
    sessions: [],
  }
}

export function loadAuditState(name?: string, baseDir?: string): AuditState {
  const targetName = sanitizeAuditName(name ?? getActiveAuditName(baseDir))
  const file = auditFilePath(targetName, baseDir)
  try {
    if (!fs.existsSync(file)) return createEmptyAuditState(targetName)
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AuditState>
    return {
      name: sanitizeAuditName(parsed.name ?? targetName),
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      hosts: Array.isArray(parsed.hosts) ? parsed.hosts : [],
      vulns: Array.isArray(parsed.vulns) ? parsed.vulns : [],
      creds: Array.isArray(parsed.creds) ? parsed.creds : [],
      sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
    }
  } catch {
    return createEmptyAuditState(targetName)
  }
}

export function saveAuditState(state: AuditState, baseDir?: string): AuditState {
  const dir = resolveAuditsDir(baseDir)
  fs.mkdirSync(dir, { recursive: true })
  const next: AuditState = { ...state, updatedAt: new Date().toISOString() }
  fs.writeFileSync(auditFilePath(next.name, baseDir), `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}

export function createAudit(name: string, baseDir?: string): AuditState {
  const clean = sanitizeAuditName(name)
  const existing = loadAuditState(clean, baseDir)
  const saved = saveAuditState(existing, baseDir)
  setActiveAuditName(clean, baseDir)
  return saved
}

export function useAudit(name: string, baseDir?: string): AuditState {
  const clean = sanitizeAuditName(name)
  setActiveAuditName(clean, baseDir)
  const state = loadAuditState(clean, baseDir)
  return saveAuditState(state, baseDir)
}

export function upsertAuditHost(
  hostInput: {
    readonly host: string
    readonly ip?: string
    readonly os?: string
    readonly ports?: readonly AuditPortRecord[]
  },
  auditName?: string,
  baseDir?: string,
): AuditState {
  const state = loadAuditState(auditName, baseDir)
  const now = new Date().toISOString()
  const key = hostInput.host.trim().toLowerCase()
  const idx = state.hosts.findIndex((h) => h.host.toLowerCase() === key)

  if (idx === -1) {
    state.hosts.push({
      host: key,
      ip: hostInput.ip,
      os: hostInput.os,
      ports: [...(hostInput.ports ?? [])],
      updatedAt: now,
    })
  } else {
    const prev = state.hosts[idx]!
    const mergedPorts = new Map<string, AuditPortRecord>()
    for (const p of prev.ports) mergedPorts.set(`${p.port}/${p.protocol}`, p)
    for (const p of hostInput.ports ?? []) mergedPorts.set(`${p.port}/${p.protocol}`, p)
    state.hosts[idx] = {
      host: prev.host,
      ip: hostInput.ip ?? prev.ip,
      os: hostInput.os ?? prev.os,
      ports: [...mergedPorts.values()].sort((a, b) => a.port - b.port),
      updatedAt: now,
    }
  }
  return saveAuditState(state, baseDir)
}

export function upsertAuditVuln(
  vulnInput: {
    readonly host: string
    readonly service?: string
    readonly title: string
    readonly severity: FindingSeverity
    readonly status?: AuditVulnStatus
    readonly evidence?: string
    readonly repro?: string
  },
  auditName?: string,
  baseDir?: string,
): AuditState {
  const state = loadAuditState(auditName, baseDir)
  const now = new Date().toISOString()
  const id = crypto
    .createHash("sha256")
    .update(`${vulnInput.host.toLowerCase()}|${vulnInput.service ?? ""}|${vulnInput.title}`)
    .digest("hex")
    .slice(0, 12)
  const idx = state.vulns.findIndex((v) => v.id === id)
  const record: AuditVulnRecord = {
    id,
    host: vulnInput.host.trim().toLowerCase(),
    service: vulnInput.service,
    title: vulnInput.title,
    severity: vulnInput.severity,
    status: vulnInput.status ?? (idx >= 0 ? state.vulns[idx]!.status : "suspected"),
    evidence: vulnInput.evidence ?? (idx >= 0 ? state.vulns[idx]!.evidence : undefined),
    repro: vulnInput.repro ?? (idx >= 0 ? state.vulns[idx]!.repro : undefined),
    updatedAt: now,
  }
  if (idx === -1) state.vulns.push(record)
  else state.vulns[idx] = record
  return saveAuditState(state, baseDir)
}

export function transitionAuditVulnStatus(
  vulnId: string,
  status: AuditVulnStatus,
  evidence?: string,
  auditName?: string,
  baseDir?: string,
): AuditState {
  const state = loadAuditState(auditName, baseDir)
  const now = new Date().toISOString()
  state.vulns = state.vulns.map((v) =>
    v.id === vulnId ? { ...v, status, evidence: evidence ?? v.evidence, updatedAt: now } : v,
  )
  return saveAuditState(state, baseDir)
}

export function recordAuditCredLeak(
  credInput: {
    readonly type: AuditCredType
    readonly source: string
    readonly rawValue: string
    readonly status?: AuditCredStatus
  },
  auditName?: string,
  baseDir?: string,
): AuditState {
  const state = loadAuditState(auditName, baseDir)
  const now = new Date().toISOString()
  const maskedValue = maskSecret(credInput.rawValue)
  const id = crypto
    .createHash("sha256")
    .update(`${credInput.type}|${credInput.source}|${maskedValue}`)
    .digest("hex")
    .slice(0, 12)
  const idx = state.creds.findIndex((c) => c.id === id)
  const record: AuditCredRecord = {
    id,
    type: credInput.type,
    source: credInput.source,
    maskedValue,
    status: credInput.status ?? "unverified",
    updatedAt: now,
  }
  if (idx === -1) state.creds.push(record)
  else state.creds[idx] = record
  return saveAuditState(state, baseDir)
}

export function addAuditSessionNote(
  scope: string,
  note: string,
  auditName?: string,
  baseDir?: string,
): AuditState {
  const state = loadAuditState(auditName, baseDir)
  state.sessions.push({
    id: crypto.randomBytes(4).toString("hex"),
    scope,
    note,
    createdAt: new Date().toISOString(),
  })
  return saveAuditState(state, baseDir)
}

export function formatAuditStateMarkdown(state: AuditState): string {
  const lines: string[] = [
    `## Engagement State: \`${state.name}\``,
    "",
    `- **Hosts**: ${state.hosts.length}`,
    `- **Vulnerabilities**: ${state.vulns.length} (confirmed: ${state.vulns.filter((v) => v.status === "confirmed").length}, suspected: ${state.vulns.filter((v) => v.status === "suspected").length}, resolved: ${state.vulns.filter((v) => v.status === "resolved").length})`,
    `- **Leaked Secrets / Keys**: ${state.creds.length}`,
    `- **Verification Notes**: ${state.sessions.length}`,
    "",
  ]
  if (state.hosts.length > 0) {
    lines.push("### Discovered Hosts", "")
    for (const h of state.hosts) {
      const ports = h.ports.map((p) => `${p.port}/${p.protocol}${p.service ? `(${p.service})` : ""}`).join(", ")
      lines.push(`- \`${h.host}\`${h.ip ? ` (${h.ip})` : ""}${h.os ? ` · OS: ${h.os}` : ""} · Ports: ${ports || "none"}`)
    }
    lines.push("")
  }
  if (state.vulns.length > 0) {
    lines.push("### Tracked Engagement Vulnerabilities", "")
    for (const v of state.vulns) {
      lines.push(`- **[${v.severity}]** \`${v.status.toUpperCase()}\` — ${v.title} (\`${v.host}\`${v.service ? ` / ${v.service}` : ""})`)
    }
    lines.push("")
  }
  return lines.join("\n")
}

export function formatAuditSummaryToast(state: AuditState): string {
  const confirmed = state.vulns.filter((v) => v.status === "confirmed").length
  const suspected = state.vulns.filter((v) => v.status === "suspected").length
  return `Engagement "${state.name}" · Hosts: ${state.hosts.length} · Vulns: ${state.vulns.length} (${confirmed} confirmed, ${suspected} suspected) · Secrets: ${state.creds.length} · Notes: ${state.sessions.length}`
}
