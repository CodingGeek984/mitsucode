import dns from "node:dns/promises"
import net from "node:net"
import tls from "node:tls"
import { getOpenSummary, mergeScanResults, type OpenFindingsSummary } from "./findings-store.js"
import { createFindingId, maskSecret, type Finding } from "./scanner.js"

export const RDAP_TIMEOUT_MS = 5_000
export const CRT_SH_TIMEOUT_MS = 6_000
export const PROFILE_TIMEOUT_MS = 4_000
export const TLS_TIMEOUT_MS = 5_000
export const HTTP_TIMEOUT_MS = 5_000

export type OsintTargetKind = "domain" | "ip" | "username"

export interface DnsInventory {
  readonly a: string[]
  readonly aaaa: string[]
  readonly mx: string[]
  readonly ns: string[]
  readonly txt: string[]
  readonly cname: string[]
  readonly caa: string[]
  readonly hasSpf: boolean
  readonly spfStrict: boolean
  readonly hasDmarc: boolean
  readonly dmarcPolicy?: string
  readonly hasDkimHint: boolean
}

export interface TlsInventory {
  readonly ok: boolean
  readonly issuer?: string
  readonly subject?: string
  readonly validFrom?: string
  readonly validTo?: string
  readonly daysRemaining?: number
  readonly protocol?: string
  readonly sans: string[]
  readonly error?: string
}

export interface RdapInventory {
  readonly ok: boolean
  readonly handle?: string
  readonly name?: string
  readonly country?: string
  readonly registrar?: string
  readonly organization?: string
  readonly status: string[]
  readonly error?: string
}

export interface HttpFingerprint {
  readonly url: string
  readonly status?: number
  readonly server?: string
  readonly poweredBy?: string
  readonly frameworks: string[]
  readonly hasRobotsTxt: boolean
  readonly hasSitemapXml: boolean
  readonly hasSecurityTxt: boolean
  readonly scriptUrls: string[]
  readonly discoveredEndpoints: string[]
  readonly exposedKeyMatches: number
}

export interface ProfileCheckResult {
  readonly platform: string
  readonly url: string
  readonly exists: boolean
  readonly status?: number
}

export interface OsintReport {
  readonly ok: boolean
  readonly kind: OsintTargetKind
  readonly target: string
  readonly dns?: DnsInventory
  readonly ptr?: string[]
  readonly rdap?: RdapInventory
  readonly tls?: TlsInventory
  readonly subdomains?: string[]
  readonly http?: HttpFingerprint
  readonly profiles?: ProfileCheckResult[]
  readonly findings: readonly Finding[]
  readonly summary: OpenFindingsSummary
  readonly message: string
}

export interface OsintDependencies {
  readonly fetchImpl?: typeof fetch
  readonly dnsImpl?: {
    readonly resolve4: (hostname: string) => Promise<string[]>
    readonly resolve6: (hostname: string) => Promise<string[]>
    readonly resolveMx: (hostname: string) => Promise<Array<{ exchange: string; priority: number }>>
    readonly resolveNs: (hostname: string) => Promise<string[]>
    readonly resolveTxt: (hostname: string) => Promise<string[][]>
    readonly resolveCname: (hostname: string) => Promise<string[]>
    readonly resolveCaa: (hostname: string) => Promise<Array<{ critical: number; issue?: string; issuewild?: string; iodef?: string }>>
    readonly reverse: (ip: string) => Promise<string[]>
  }
  readonly tlsInspectImpl?: (host: string, port: number, timeoutMs: number) => Promise<TlsInventory>
}

const JS_SECRET_PATTERNS: ReadonlyArray<{ readonly name: string; readonly re: RegExp }> = [
  { name: "AWS Access Key", re: /\b(AKIA[0-9A-Z]{16})\b/g },
  { name: "GitHub Token", re: /\b(gh[pousr]_[A-Za-z0-9_]{30,})\b/g },
  { name: "OpenAI / OpenRouter Key", re: /\b(sk-(?:or-v1-|proj-)?[A-Za-z0-9_-]{24,})\b/g },
  { name: "Stripe Live Secret", re: /\b(sk_live_[A-Za-z0-9]{20,})\b/g },
  { name: "Google API Key", re: /\b(AIza[0-9A-Za-z_-]{35})\b/g },
  { name: "Private Key Block", re: /(-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/g },
]

const JS_ENDPOINT_RE = /["'`](\/(?:api|v[1-9]|graphql|auth|admin|internal)\/[A-Za-z0-9_./:-]{1,80})["'`]/g

const DEV_PLATFORMS: ReadonlyArray<{ readonly platform: string; readonly url: (u: string) => string }> = [
  { platform: "GitHub", url: (u) => `https://github.com/${encodeURIComponent(u)}` },
  { platform: "GitLab", url: (u) => `https://gitlab.com/${encodeURIComponent(u)}` },
  { platform: "HackerNews", url: (u) => `https://hacker-news.firebaseio.com/v0/user/${encodeURIComponent(u)}.json` },
  { platform: "Dev.to", url: (u) => `https://dev.to/${encodeURIComponent(u)}` },
  { platform: "Keybase", url: (u) => `https://keybase.io/${encodeURIComponent(u)}` },
  { platform: "PyPI", url: (u) => `https://pypi.org/user/${encodeURIComponent(u)}/` },
  { platform: "npm", url: (u) => `https://www.npmjs.com/~${encodeURIComponent(u)}` },
  { platform: "Reddit", url: (u) => `https://www.reddit.com/user/${encodeURIComponent(u)}/about.json` },
]

export function detectOsintTargetKind(rawTarget: string): { kind: OsintTargetKind; normalized: string } {
  const trimmed = rawTarget.trim()
  if (trimmed.startsWith("@")) {
    return { kind: "username", normalized: trimmed.slice(1).trim() }
  }
  const unbracketed = trimmed.replace(/^\[|\]$/g, "")
  if (net.isIP(unbracketed)) {
    return { kind: "ip", normalized: unbracketed }
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      if (net.isIP(parsed.hostname.replace(/^\[|\]$/g, ""))) {
        return { kind: "ip", normalized: parsed.hostname.replace(/^\[|\]$/g, "") }
      }
      return { kind: "domain", normalized: parsed.hostname.toLowerCase() }
    } catch {
      return { kind: "domain", normalized: trimmed.toLowerCase() }
    }
  }
  return {
    kind: "domain",
    normalized: trimmed
      .toLowerCase()
      .replace(/\/.*$/, "")
      .replace(/:\d+$/, "")
      .replace(/\.$/, ""),
  }
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
  init: RequestInit = {},
): Promise<Response | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchFn(url, {
      ...init,
      headers: {
        "User-Agent": "MitsuCode-Passive-Inventory/1.0",
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    })
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export function parseDnsTxtEmailAuth(txtRecords: readonly string[]): {
  readonly hasSpf: boolean
  readonly spfStrict: boolean
  readonly hasDmarc: boolean
  readonly dmarcPolicy?: string
  readonly hasDkimHint: boolean
} {
  const joined = txtRecords.map((r) => r.trim())
  const spf = joined.find((r) => /^v=spf1\b/i.test(r))
  const dmarc = joined.find((r) => /^v=dmarc1\b/i.test(r))
  const dmarcPolicy = dmarc ? /\bp=([a-z]+)/i.exec(dmarc)?.[1]?.toLowerCase() : undefined
  const hasDkimHint = joined.some((r) => /\bv=dkim1\b|dkim/i.test(r))
  return {
    hasSpf: Boolean(spf),
    spfStrict: Boolean(spf && /(?:-all|~all)\b/i.test(spf)),
    hasDmarc: Boolean(dmarc),
    dmarcPolicy,
    hasDkimHint,
  }
}

export async function inspectDns(domain: string, deps?: OsintDependencies): Promise<DnsInventory> {
  const resolver = deps?.dnsImpl ?? dns
  const safe = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn()
    } catch {
      return fallback
    }
  }

  const [a, aaaa, mxRaw, ns, txtRaw, dmarcTxtRaw, cname, caaRaw] = await Promise.all([
    safe(() => resolver.resolve4(domain), []),
    safe(() => resolver.resolve6(domain), []),
    safe(() => resolver.resolveMx(domain), []),
    safe(() => resolver.resolveNs(domain), []),
    safe(() => resolver.resolveTxt(domain), []),
    safe(() => resolver.resolveTxt(`_dmarc.${domain}`), []),
    safe(() => resolver.resolveCname(domain), []),
    safe(() => resolver.resolveCaa(domain), []),
  ])

  const txt = [...txtRaw.map((chunks) => chunks.join("")), ...dmarcTxtRaw.map((chunks) => chunks.join(""))]
  const mx = mxRaw.map((m) => `${m.priority} ${m.exchange}`)
  const caa = caaRaw.map((c) => c.issue ?? c.issuewild ?? c.iodef ?? String(c.critical))
  const auth = parseDnsTxtEmailAuth(txt)

  return {
    a,
    aaaa,
    mx,
    ns,
    txt,
    cname,
    caa,
    ...auth,
  }
}

export async function inspectTlsCertificate(host: string, port = 443, timeoutMs = TLS_TIMEOUT_MS): Promise<TlsInventory> {
  return new Promise<TlsInventory>((resolve) => {
    let settled = false
    const done = (result: TlsInventory) => {
      if (settled) return
      settled = true
      resolve(result)
    }

    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) ? undefined : host,
      rejectUnauthorized: false,
      timeout: timeoutMs,
    })

    const timer = setTimeout(() => {
      socket.destroy()
      done({ ok: false, sans: [], error: `TLS handshake timeout (${timeoutMs}ms)` })
    }, timeoutMs)

    socket.once("secureConnect", () => {
      clearTimeout(timer)
      try {
        const cert = socket.getPeerCertificate()
        const protocol = socket.getProtocol() ?? undefined
        const validTo = cert.valid_to
        const validFrom = cert.valid_from
        const daysRemaining = validTo
          ? Math.floor((Date.parse(validTo) - Date.now()) / (1000 * 60 * 60 * 24))
          : undefined
        const sans = (cert.subjectaltname ?? "")
          .split(",")
          .map((s: string) => s.trim().replace(/^DNS:/i, ""))
          .filter(Boolean)
        const issuer = cert.issuer ? Object.values(cert.issuer).filter(Boolean).join(", ") : undefined
        const subject = cert.subject ? Object.values(cert.subject).filter(Boolean).join(", ") : undefined
        socket.end()
        done({
          ok: true,
          issuer,
          subject,
          validFrom,
          validTo,
          daysRemaining,
          protocol,
          sans,
        })
      } catch (err) {
        socket.destroy()
        done({ ok: false, sans: [], error: err instanceof Error ? err.message : String(err) })
      }
    })

    socket.once("error", (err: Error) => {
      clearTimeout(timer)
      done({ ok: false, sans: [], error: err.message })
    })
  })
}

export async function queryRdap(
  kind: "domain" | "ip",
  target: string,
  fetchFn: typeof fetch = globalThis.fetch,
  timeoutMs = RDAP_TIMEOUT_MS,
): Promise<RdapInventory> {
  const endpoint =
    kind === "ip"
      ? `https://rdap.org/ip/${encodeURIComponent(target)}`
      : `https://rdap.org/domain/${encodeURIComponent(target)}`
  const res = await fetchWithTimeout(fetchFn, endpoint, timeoutMs)
  if (!res || !res.ok) {
    return { ok: false, status: [], error: res ? `RDAP HTTP ${res.status}` : "RDAP timeout/unreachable" }
  }
  try {
    const json = (await res.json()) as Record<string, unknown>
    const entities = Array.isArray(json.entities) ? (json.entities as Array<Record<string, unknown>>) : []
    let registrar: string | undefined
    let organization: string | undefined
    for (const ent of entities) {
      const roles = Array.isArray(ent.roles) ? (ent.roles as string[]) : []
      const vcard = Array.isArray(ent.vcardArray) ? (ent.vcardArray as unknown[]) : []
      const vcardItems = Array.isArray(vcard[1]) ? (vcard[1] as Array<unknown[]>) : []
      const fnEntry = vcardItems.find((row) => Array.isArray(row) && row[0] === "fn")
      const label = typeof fnEntry?.[3] === "string" ? fnEntry[3] : typeof ent.handle === "string" ? ent.handle : undefined
      if (roles.includes("registrar") && label) registrar = label
      if ((roles.includes("registrant") || roles.includes("administrative") || roles.includes("technical")) && label && !organization) {
        organization = label
      }
    }
    return {
      ok: true,
      handle: typeof json.handle === "string" ? json.handle : undefined,
      name: typeof json.name === "string" ? json.name : undefined,
      country: typeof json.country === "string" ? json.country : undefined,
      registrar,
      organization: organization ?? (typeof json.name === "string" ? json.name : undefined),
      status: Array.isArray(json.status) ? json.status.filter((s): s is string => typeof s === "string") : [],
    }
  } catch (err) {
    return { ok: false, status: [], error: err instanceof Error ? err.message : String(err) }
  }
}

export async function queryCrtShSubdomains(
  domain: string,
  fetchFn: typeof fetch = globalThis.fetch,
  timeoutMs = CRT_SH_TIMEOUT_MS,
): Promise<string[]> {
  const url = `https://crt.sh/?q=%25.${encodeURIComponent(domain)}&output=json`
  const res = await fetchWithTimeout(fetchFn, url, timeoutMs)
  if (!res || !res.ok) return []
  try {
    const data = (await res.json()) as Array<{ name_value?: string }>
    if (!Array.isArray(data)) return []
    const set = new Set<string>()
    for (const row of data) {
      if (typeof row?.name_value !== "string") continue
      for (const name of row.name_value.split(/\r?\n/)) {
        const clean = name.trim().toLowerCase().replace(/^\*\./, "")
        if (clean && (clean === domain || clean.endsWith(`.${domain}`))) {
          set.add(clean)
        }
      }
      if (set.size >= 100) break
    }
    return [...set].sort()
  } catch {
    return []
  }
}

async function fingerprintHttp(
  domain: string,
  fetchFn: typeof fetch,
  addFinding: (item: Omit<Finding, "id" | "status" | "source" | "createdAt" | "updatedAt">) => void,
): Promise<HttpFingerprint | undefined> {
  const baseUrl = `https://${domain}`
  const res = await fetchWithTimeout(fetchFn, baseUrl, HTTP_TIMEOUT_MS)
  if (!res) return undefined

  const server = res.headers.get("server") ?? undefined
  const poweredBy = res.headers.get("x-powered-by") ?? undefined
  const html = (await res.text().catch(() => "")).slice(0, 200_000)

  const frameworks: string[] = []
  if (poweredBy) frameworks.push(poweredBy)
  if (/__NEXT_DATA__|_next\/static/i.test(html)) frameworks.push("Next.js")
  if (/__NUXT__/i.test(html)) frameworks.push("Nuxt")
  if (/wp-content|wp-includes/i.test(html)) frameworks.push("WordPress")
  if (/data-reactroot|__REACT_DEVTOOLS/i.test(html)) frameworks.push("React")
  if (/ng-version/i.test(html)) frameworks.push("Angular")

  const [robotsRes, sitemapRes, securityTxtRes] = await Promise.all([
    fetchWithTimeout(fetchFn, `${baseUrl}/robots.txt`, HTTP_TIMEOUT_MS),
    fetchWithTimeout(fetchFn, `${baseUrl}/sitemap.xml`, HTTP_TIMEOUT_MS),
    fetchWithTimeout(fetchFn, `${baseUrl}/.well-known/security.txt`, HTTP_TIMEOUT_MS),
  ])

  const scriptUrls: string[] = []
  const scriptRe = /<script[^>]+src=["']([^"']+\.js(?:\?[^"']*)?)["']/gi
  let match: RegExpExecArray | null
  while ((match = scriptRe.exec(html)) !== null) {
    try {
      const resolved = new URL(match[1]!, baseUrl).toString()
      if (!scriptUrls.includes(resolved)) scriptUrls.push(resolved)
    } catch {
      // ignore invalid script URL
    }
    if (scriptUrls.length >= 5) break
  }

  const discoveredEndpoints = new Set<string>()
  let exposedKeyMatches = 0

  for (const scriptUrl of scriptUrls) {
    const jsRes = await fetchWithTimeout(fetchFn, scriptUrl, HTTP_TIMEOUT_MS)
    if (!jsRes || !jsRes.ok) continue
    const jsBody = (await jsRes.text().catch(() => "")).slice(0, 256_000)

    let epMatch: RegExpExecArray | null
    JS_ENDPOINT_RE.lastIndex = 0
    while ((epMatch = JS_ENDPOINT_RE.exec(jsBody)) !== null) {
      if (epMatch[1]) discoveredEndpoints.add(epMatch[1])
      if (discoveredEndpoints.size >= 25) break
    }

    for (const pattern of JS_SECRET_PATTERNS) {
      pattern.re.lastIndex = 0
      const secretMatch = pattern.re.exec(jsBody)
      if (secretMatch && secretMatch[1]) {
        exposedKeyMatches++
        addFinding({
          severity: "CRITICAL",
          category: "A02:2021 Cryptographic Failures / Secret Exposure",
          ruleId: "ASSET_JS_EXPOSED_SECRET",
          title: `Potential ${pattern.name} exposed in public JS bundle`,
          file: scriptUrl,
          lineStart: 1,
          lineEnd: 1,
          snippet: maskSecret(secretMatch[1]),
          description: `Public client-side JavaScript at ${scriptUrl} appears to contain a hardcoded ${pattern.name}.`,
          recommendation: "Rotate the exposed credential immediately and move secret usage to a server-side backend.",
          reproCommand: `curl -sS '${scriptUrl}' | head -c 400`,
        })
      }
    }
  }

  return {
    url: baseUrl,
    status: res.status,
    server,
    poweredBy,
    frameworks: [...new Set(frameworks)],
    hasRobotsTxt: Boolean(robotsRes && robotsRes.ok),
    hasSitemapXml: Boolean(sitemapRes && sitemapRes.ok),
    hasSecurityTxt: Boolean(securityTxtRes && securityTxtRes.ok),
    scriptUrls,
    discoveredEndpoints: [...discoveredEndpoints],
    exposedKeyMatches,
  }
}

export async function checkPublicProfiles(
  username: string,
  fetchFn: typeof fetch = globalThis.fetch,
  timeoutMs = PROFILE_TIMEOUT_MS,
): Promise<ProfileCheckResult[]> {
  const clean = username.trim().replace(/^@/, "")
  return Promise.all(
    DEV_PLATFORMS.map(async (entry) => {
      const url = entry.url(clean)
      const res = await fetchWithTimeout(fetchFn, url, timeoutMs, { method: "GET" })
      if (!res) return { platform: entry.platform, url, exists: false }
      let exists = res.status >= 200 && res.status < 300
      if (exists && entry.platform === "HackerNews") {
        const body = await res.text().catch(() => "")
        exists = body.trim() !== "null" && body.includes(`"id"`)
      }
      return { platform: entry.platform, url, exists, status: res.status }
    }),
  )
}

export async function runPassiveOsint(
  workspaceRoot: string,
  rawTarget: string,
  deps?: OsintDependencies,
): Promise<OsintReport> {
  const trimmed = rawTarget.trim()
  if (!trimmed) {
    return {
      ok: false,
      kind: "domain",
      target: "",
      findings: [],
      summary: getOpenSummary([]),
      message: "Usage: /osint <domain | url | ip | @username>",
    }
  }

  const fetchFn = deps?.fetchImpl ?? globalThis.fetch
  const { kind, normalized } = detectOsintTargetKind(trimmed)
  const now = new Date().toISOString()
  const findings: Finding[] = []
  const seen = new Set<string>()

  const addFinding = (item: Omit<Finding, "id" | "status" | "source" | "createdAt" | "updatedAt">) => {
    const id = createFindingId(item.file, item.ruleId, item.snippet)
    if (seen.has(id)) return
    seen.add(id)
    findings.push({
      ...item,
      id,
      status: "OPEN",
      source: "asset",
      createdAt: now,
      updatedAt: now,
    })
  }

  if (kind === "username") {
    const profiles = await checkPublicProfiles(normalized, fetchFn)
    const found = profiles.filter((p) => p.exists)
    return {
      ok: true,
      kind,
      target: `@${normalized}`,
      profiles,
      findings: [],
      summary: getOpenSummary([]),
      message:
        found.length > 0
          ? `[ASSET] @${normalized}: found ${found.length}/${profiles.length} public dev profiles (${found.map((p) => p.platform).join(", ")}).`
          : `[ASSET] @${normalized}: 0/${profiles.length} public dev profiles matched.`,
    }
  }

  if (kind === "ip") {
    const resolver = deps?.dnsImpl ?? dns
    const [ptr, rdap] = await Promise.all([
      resolver.reverse(normalized).catch(() => [] as string[]),
      queryRdap("ip", normalized, fetchFn),
    ])
    return {
      ok: true,
      kind,
      target: normalized,
      ptr,
      rdap,
      findings: [],
      summary: getOpenSummary([]),
      message: `[ASSET] IP ${normalized} · PTR: ${ptr.join(", ") || "none"} · Org: ${rdap.organization ?? "unknown"} · Country: ${rdap.country ?? "unknown"} · Handle: ${rdap.handle ?? "n/a"}`,
    }
  }

  // Domain / URL passive inventory
  const tlsInspect = deps?.tlsInspectImpl ?? inspectTlsCertificate
  const [dnsInfo, rdap, tlsInfo, subdomains, http] = await Promise.all([
    inspectDns(normalized, deps),
    queryRdap("domain", normalized, fetchFn),
    tlsInspect(normalized, 443, TLS_TIMEOUT_MS),
    queryCrtShSubdomains(normalized, fetchFn),
    fingerprintHttp(normalized, fetchFn, addFinding),
  ])

  if (!dnsInfo.hasSpf) {
    addFinding({
      severity: "MEDIUM",
      category: "DNS / Email Authentication",
      ruleId: "ASSET_MISSING_SPF",
      title: `Missing SPF TXT record for ${normalized}`,
      file: normalized,
      lineStart: 1,
      lineEnd: 1,
      snippet: `DNS TXT(${normalized}) -> no v=spf1 record`,
      description: `Domain ${normalized} has no SPF record, increasing email spoofing risk.`,
      recommendation: "Publish a strict SPF TXT record (e.g., `v=spf1 -all` if domain does not send mail).",
      reproCommand: `dig +short TXT ${normalized}`,
    })
  }

  if (!dnsInfo.hasDmarc) {
    addFinding({
      severity: "MEDIUM",
      category: "DNS / Email Authentication",
      ruleId: "ASSET_MISSING_DMARC",
      title: `Missing DMARC record for ${normalized}`,
      file: normalized,
      lineStart: 1,
      lineEnd: 1,
      snippet: `DNS TXT(_dmarc.${normalized}) -> no v=DMARC1 record`,
      description: `Domain ${normalized} has no DMARC policy, leaving domain spoofing unmonitored.`,
      recommendation: "Add a `_dmarc` TXT record starting with `v=DMARC1; p=quarantine;` or `p=reject;`.",
      reproCommand: `dig +short TXT _dmarc.${normalized}`,
    })
  }

  if (dnsInfo.caa.length === 0) {
    addFinding({
      severity: "LOW",
      category: "DNS / Certificate Governance",
      ruleId: "ASSET_MISSING_CAA",
      title: `Missing CAA record for ${normalized}`,
      file: normalized,
      lineStart: 1,
      lineEnd: 1,
      snippet: `DNS CAA(${normalized}) -> empty`,
      description: `No CAA record restricts which Certificate Authorities may issue TLS certificates for ${normalized}.`,
      recommendation: "Publish DNS CAA records restricting issuance to your authorized CA(s).",
      reproCommand: `dig +short CAA ${normalized}`,
    })
  }

  if (tlsInfo.ok) {
    if (tlsInfo.daysRemaining !== undefined && tlsInfo.daysRemaining < 0) {
      addFinding({
        severity: "CRITICAL",
        category: "TLS / Transport Security",
        ruleId: "ASSET_TLS_EXPIRED",
        title: `Expired TLS certificate on ${normalized}`,
        file: normalized,
        lineStart: 1,
        lineEnd: 1,
        snippet: `TLS valid_to=${tlsInfo.validTo} (${tlsInfo.daysRemaining}d)`,
        description: `The TLS certificate for ${normalized} expired on ${tlsInfo.validTo}.`,
        recommendation: "Renew and deploy a valid TLS certificate immediately.",
        reproCommand: `openssl s_client -connect ${normalized}:443 -servername ${normalized} </dev/null 2>/dev/null | openssl x509 -noout -dates`,
      })
    } else if (tlsInfo.daysRemaining !== undefined && tlsInfo.daysRemaining < 14) {
      addFinding({
        severity: "HIGH",
        category: "TLS / Transport Security",
        ruleId: "ASSET_TLS_EXPIRING_SOON",
        title: `TLS certificate expiring in ${tlsInfo.daysRemaining} day(s) on ${normalized}`,
        file: normalized,
        lineStart: 1,
        lineEnd: 1,
        snippet: `TLS valid_to=${tlsInfo.validTo} (${tlsInfo.daysRemaining}d remaining)`,
        description: `The TLS certificate for ${normalized} expires soon (${tlsInfo.validTo}).`,
        recommendation: "Renew the certificate and enable automated ACME renewal.",
        reproCommand: `openssl s_client -connect ${normalized}:443 -servername ${normalized} </dev/null 2>/dev/null | openssl x509 -noout -dates`,
      })
    }

    if (tlsInfo.protocol && /^TLSv1(?:\.0|\.1)?$/i.test(tlsInfo.protocol)) {
      addFinding({
        severity: "HIGH",
        category: "TLS / Transport Security",
        ruleId: "ASSET_TLS_DEPRECATED_PROTOCOL",
        title: `Deprecated TLS protocol (${tlsInfo.protocol}) negotiated on ${normalized}`,
        file: normalized,
        lineStart: 1,
        lineEnd: 1,
        snippet: `Negotiated protocol: ${tlsInfo.protocol}`,
        description: `${normalized} negotiated legacy protocol ${tlsInfo.protocol}, which is deprecated and insecure.`,
        recommendation: "Disable TLS 1.0/1.1 and enforce TLS 1.2+ (prefer TLS 1.3).",
      })
    }
  }

  if (http && !http.hasSecurityTxt) {
    addFinding({
      severity: "LOW",
      category: "Security Governance",
      ruleId: "ASSET_MISSING_SECURITY_TXT",
      title: `Missing /.well-known/security.txt on ${normalized}`,
      file: normalized,
      lineStart: 1,
      lineEnd: 1,
      snippet: `GET https://${normalized}/.well-known/security.txt -> missing`,
      description: `No RFC 9116 security.txt disclosure policy found on ${normalized}.`,
      recommendation: "Publish `/.well-known/security.txt` with vulnerability disclosure contacts.",
      reproCommand: `curl -i https://${normalized}/.well-known/security.txt`,
    })
  }

  const merged = mergeScanResults(workspaceRoot, [normalized], findings, "asset")
  const summary = getOpenSummary(merged.findings)
  const parts = [
    `[ASSET] ${normalized}`,
    `A:${dnsInfo.a.length} MX:${dnsInfo.mx.length} Subdomains:${subdomains.length}`,
    tlsInfo.ok ? `TLS:${tlsInfo.protocol ?? "ok"} (${tlsInfo.daysRemaining ?? "?"}d)` : "TLS:n/a",
    http?.server ? `Server:${http.server}` : undefined,
    `Risks:${findings.length}`,
  ].filter(Boolean)

  return {
    ok: true,
    kind,
    target: normalized,
    dns: dnsInfo,
    rdap,
    tls: tlsInfo,
    subdomains,
    http,
    findings,
    summary,
    message: parts.join(" · "),
  }
}
