import fs from "fs"
import net from "net"
import path from "path"
import { logScopeEvent } from "./scope.js"

export type TargetScopeKind = "domain" | "ip" | "cidr" | "url"

export interface TargetScopeEntry {
  readonly raw: string
  readonly normalized: string
  readonly kind: TargetScopeKind
  readonly host: string
  readonly cidrPrefix?: number
  readonly addedAt: string
}

export interface TargetScopeDecision {
  readonly allowed: boolean
  readonly host: string
  readonly matchedRule?: string
  readonly reason: string
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

export function targetScopePath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "target-scope.json")
}

function ipv4ToInt(ip: string): number | undefined {
  const parts = ip.split(".")
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return undefined
    const num = Number(part)
    if (num < 0 || num > 255) return undefined
    value = (value << 8) | num
  }
  return value >>> 0
}

function isIpv4InCidr(ip: string, cidrHost: string, prefix: number): boolean {
  const ipInt = ipv4ToInt(ip)
  const netInt = ipv4ToInt(cidrHost)
  if (ipInt === undefined || netInt === undefined) return false
  if (prefix < 0 || prefix > 32) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (ipInt & mask) === (netInt & mask)
}

export function extractTargetHost(rawTarget: string): string | undefined {
  const trimmed = rawTarget.trim()
  if (!trimmed) return undefined

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).hostname.toLowerCase().replace(/^\[|\]$/g, "")
    } catch {
      return undefined
    }
  }

  // CIDR notation
  const cidrMatch = /^([0-9.]+)\/(\d{1,2})$/.exec(trimmed)
  if (cidrMatch && net.isIPv4(cidrMatch[1]!)) {
    return cidrMatch[1]!
  }

  // Raw IPv6 with or without brackets
  const unbracketed = trimmed.replace(/^\[|\]$/g, "")
  if (net.isIP(unbracketed)) {
    return unbracketed.toLowerCase()
  }

  // host:port or domain/path
  try {
    const parsed = new URL(`http://${trimmed}`)
    return parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
  } catch {
    return undefined
  }
}

export function parseTargetScopeEntry(rawTarget: string): TargetScopeEntry | undefined {
  const trimmed = rawTarget.trim()
  if (!trimmed) return undefined
  const now = new Date().toISOString()

  // CIDR (IPv4)
  const cidrMatch = /^([0-9.]+)\/(\d{1,2})$/.exec(trimmed)
  if (cidrMatch) {
    const ip = cidrMatch[1]!
    const prefix = Number(cidrMatch[2]!)
    if (!net.isIPv4(ip) || prefix < 0 || prefix > 32) return undefined
    return {
      raw: trimmed,
      normalized: `${ip}/${prefix}`,
      kind: "cidr",
      host: ip,
      cidrPrefix: prefix,
      addedAt: now,
    }
  }

  // Full URL
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
      if (!host) return undefined
      return {
        raw: trimmed,
        normalized: `${parsed.protocol}//${parsed.host}`,
        kind: "url",
        host,
        addedAt: now,
      }
    } catch {
      return undefined
    }
  }

  // Plain IP
  const unbracketed = trimmed.replace(/^\[|\]$/g, "")
  if (net.isIP(unbracketed)) {
    return {
      raw: trimmed,
      normalized: unbracketed.toLowerCase(),
      kind: "ip",
      host: unbracketed.toLowerCase(),
      addedAt: now,
    }
  }

  // Domain (allow optional leading wildcard *.example.com)
  const cleanedDomain = trimmed
    .toLowerCase()
    .replace(/^\*\./, "")
    .replace(/\.$/, "")
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(cleanedDomain)) {
    return undefined
  }

  return {
    raw: trimmed,
    normalized: cleanedDomain,
    kind: "domain",
    host: cleanedDomain,
    addedAt: now,
  }
}

export function loadTargetScope(workspaceRoot: string): TargetScopeEntry[] {
  const file = targetScopePath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return []
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is TargetScopeEntry =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as TargetScopeEntry).normalized === "string" &&
        typeof (item as TargetScopeEntry).host === "string",
    )
  } catch {
    return []
  }
}

export function saveTargetScope(workspaceRoot: string, entries: readonly TargetScopeEntry[]): TargetScopeEntry[] {
  const root = path.resolve(workspaceRoot)
  fs.mkdirSync(path.join(root, ".mitsucode"), { recursive: true })
  const copy = [...entries]
  fs.writeFileSync(targetScopePath(root), `${JSON.stringify(copy, null, 2)}\n`, "utf8")
  return copy
}

export function addTargetToScope(
  workspaceRoot: string,
  rawTarget: string,
): { readonly ok: boolean; readonly entry?: TargetScopeEntry; readonly entries: TargetScopeEntry[]; readonly message: string } {
  const entry = parseTargetScopeEntry(rawTarget)
  const existing = loadTargetScope(workspaceRoot)
  if (!entry) {
    return {
      ok: false,
      entries: existing,
      message: `Invalid scope target "${rawTarget}". Expected domain, IP, IPv4 CIDR, or http(s) URL.`,
    }
  }
  const duplicate = existing.find((item) => item.normalized === entry.normalized)
  if (duplicate) {
    return {
      ok: true,
      entry: duplicate,
      entries: existing,
      message: `Target "${entry.normalized}" is already in authorized scope.`,
    }
  }
  const saved = saveTargetScope(workspaceRoot, [...existing, entry])
  return {
    ok: true,
    entry,
    entries: saved,
    message: `Added ${entry.kind.toUpperCase()} "${entry.normalized}" to authorized test scope (${saved.length} target(s)).`,
  }
}

export function removeTargetFromScope(
  workspaceRoot: string,
  rawTarget: string,
): { readonly ok: boolean; readonly entries: TargetScopeEntry[]; readonly message: string } {
  const existing = loadTargetScope(workspaceRoot)
  const trimmed = rawTarget.trim().toLowerCase()
  const parsed = parseTargetScopeEntry(rawTarget)
  const next = existing.filter(
    (item) =>
      item.raw.toLowerCase() !== trimmed &&
      item.normalized.toLowerCase() !== trimmed &&
      item.host.toLowerCase() !== trimmed &&
      (!parsed || item.normalized !== parsed.normalized),
  )
  if (next.length === existing.length) {
    return {
      ok: false,
      entries: existing,
      message: `Target "${rawTarget}" not found in authorized scope.`,
    }
  }
  const saved = saveTargetScope(workspaceRoot, next)
  return {
    ok: true,
    entries: saved,
    message: `Removed "${rawTarget}" from authorized test scope (${saved.length} remaining).`,
  }
}

export function clearTargetScope(workspaceRoot: string): { readonly entries: TargetScopeEntry[]; readonly message: string } {
  saveTargetScope(workspaceRoot, [])
  return {
    entries: [],
    message: "Cleared all external targets from authorized scope (localhost/127.0.0.1 remain allowed).",
  }
}

export function isLocalhostTarget(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "")
  return LOCAL_HOSTS.has(normalized) || normalized === "127.0.0.1" || normalized.startsWith("127.")
}

export function checkActiveTargetScope(workspaceRoot: string, rawTarget: string): TargetScopeDecision {
  const host = extractTargetHost(rawTarget)
  if (!host) {
    return {
      allowed: false,
      host: rawTarget,
      reason: `[GUARD BLOCKED] Invalid target "${rawTarget}". Provide a valid URL, domain, or IP.`,
    }
  }

  if (isLocalhostTarget(host)) {
    return {
      allowed: true,
      host,
      matchedRule: "LOCALHOST",
      reason: `Local target "${host}" is always permitted.`,
    }
  }

  const entries = loadTargetScope(workspaceRoot)
  for (const entry of entries) {
    if (entry.kind === "cidr" && entry.cidrPrefix !== undefined) {
      if (net.isIPv4(host) && isIpv4InCidr(host, entry.host, entry.cidrPrefix)) {
        return {
          allowed: true,
          host,
          matchedRule: entry.normalized,
          reason: `Target "${host}" matches scoped CIDR ${entry.normalized}.`,
        }
      }
      continue
    }

    if (entry.kind === "ip") {
      if (host === entry.host) {
        return {
          allowed: true,
          host,
          matchedRule: entry.normalized,
          reason: `Target "${host}" matches scoped IP ${entry.normalized}.`,
        }
      }
      continue
    }

    // Domain or URL: exact match or subdomain match
    if (host === entry.host || host.endsWith(`.${entry.host}`)) {
      return {
        allowed: true,
        host,
        matchedRule: entry.normalized,
        reason: `Target "${host}" matches scoped target ${entry.normalized}.`,
      }
    }
  }

  logScopeEvent(workspaceRoot, {
    mode: "LOCKED",
    action: "read",
    targetPath: rawTarget,
    rule: "TARGET_OUT_OF_SCOPE",
    reason: `Active check against "${host}" blocked (not in /scope)`,
    allowed: false,
  })

  return {
    allowed: false,
    host,
    reason: `[GUARD BLOCKED] Target "${host}" is outside authorized scope. Add it explicitly via \`/scope add ${host}\` before running active checks.`,
  }
}

export function formatTargetScopeList(workspaceRoot: string): string {
  const entries = loadTargetScope(workspaceRoot)
  if (entries.length === 0) {
    return "Authorized active targets: localhost, 127.0.0.1, ::1 (built-in). No external targets added. Use `/scope add <domain|ip|cidr|url>`."
  }
  const list = entries.map((e) => `${e.normalized} [${e.kind}]`).join(", ")
  return `Authorized active targets (${entries.length} external + localhost): ${list}`
}
