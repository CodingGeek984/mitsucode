import { getOpenSummary, mergeScanResults, type OpenFindingsSummary } from "./findings-store.js"
import { createFindingId, type Finding, type FindingSeverity } from "./scanner.js"

export const PROBE_REQUEST_TIMEOUT_MS = 3_000
const EVIL_PROBE_ORIGIN = "https://evil.mitsucode.invalid"

const ALLOWED_LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

const SENSITIVE_PATHS: ReadonlyArray<{
  readonly path: string
  readonly severity: FindingSeverity
  readonly title: string
  readonly matchBody?: RegExp
  readonly rejectHtml?: boolean
}> = [
  {
    path: "/.env",
    severity: "CRITICAL",
    title: "Exposed /.env file on local HTTP server",
    matchBody: /^[A-Z0-9_]{2,}\s*=/m,
    rejectHtml: true,
  },
  {
    path: "/.git/HEAD",
    severity: "CRITICAL",
    title: "Exposed /.git/HEAD repository metadata",
    matchBody: /^(?:ref:\s*refs\/|[0-9a-f]{40})/i,
    rejectHtml: true,
  },
  {
    path: "/debug",
    severity: "HIGH",
    title: "Exposed /debug endpoint on local server",
    rejectHtml: false,
  },
  {
    path: "/swagger",
    severity: "MEDIUM",
    title: "Exposed /swagger API documentation endpoint",
    matchBody: /swagger|openapi|api-docs/i,
  },
  {
    path: "/openapi.json",
    severity: "MEDIUM",
    title: "Exposed /openapi.json API schema",
    matchBody: /"openapi"\s*:|"swagger"\s*:/i,
    rejectHtml: true,
  },
  {
    path: "/actuator",
    severity: "HIGH",
    title: "Exposed Spring Boot /actuator management endpoint",
    matchBody: /"_links"|actuator|health|env/i,
    rejectHtml: true,
  },
]

const STACK_TRACE_RE =
  /(?:Traceback \(most recent call last\)|at\s+[A-Za-z0-9_$.]+\s+\([^)]+:\d+:\d+\)|Werkzeug Debugger|Django Version:|Exception Type:|UnhandledPromiseRejection|ReferenceError:|TypeError:|SyntaxError:|SQLSTATE\[)/i

export interface ProbeTargetValidation {
  readonly ok: boolean
  readonly url?: URL
  readonly reason?: string
}

export interface ProbeReport {
  readonly ok: boolean
  readonly blocked: boolean
  readonly target: string
  readonly findings: readonly Finding[]
  readonly summary: OpenFindingsSummary
  readonly message: string
}

export function validateLocalProbeTarget(rawUrl: string): ProbeTargetValidation {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return {
      ok: false,
      reason: "Usage: /probe <http://localhost:PORT> — provide a local URL to probe.",
    }
  }
  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(normalized)
  } catch {
    return {
      ok: false,
      reason: `[GUARD] Invalid URL: "${trimmed}". Expected http://localhost:<port> or http://127.0.0.1:<port>.`,
    }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `[GUARD] Unsupported protocol "${parsed.protocol}". /probe only supports http:// or https:// on localhost.`,
    }
  }

  const host = parsed.hostname.toLowerCase()
  if (!ALLOWED_LOCAL_HOSTS.has(host)) {
    return {
      ok: false,
      reason: `[GUARD BLOCKED] External target "${parsed.hostname}" is forbidden. /probe only scans localhost, 127.0.0.1, or [::1].`,
    }
  }

  return { ok: true, url: parsed }
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetchFn(url, { ...init, redirect: "manual", signal: controller.signal })
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

function getSetCookies(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] }
  if (typeof h.getSetCookie === "function") {
    const list = h.getSetCookie()
    if (Array.isArray(list) && list.length > 0) return list
  }
  const single = headers.get("set-cookie")
  return single ? [single] : []
}

export async function runLocalProbe(
  workspaceRoot: string,
  rawUrl: string,
  options?: {
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
  },
): Promise<ProbeReport> {
  const validation = validateLocalProbeTarget(rawUrl)
  if (!validation.ok || !validation.url) {
    return {
      ok: false,
      blocked: true,
      target: rawUrl,
      findings: [],
      summary: getOpenSummary([]),
      message: validation.reason ?? "[GUARD BLOCKED] Invalid local probe target.",
    }
  }

  const targetUrl = validation.url
  const originLabel = `${targetUrl.protocol}//${targetUrl.host}`
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? PROBE_REQUEST_TIMEOUT_MS
  const now = new Date().toISOString()

  const baseRes = await fetchWithTimeout(
    fetchFn,
    targetUrl.toString(),
    {
      method: "GET",
      headers: {
        Origin: EVIL_PROBE_ORIGIN,
        "User-Agent": "MitsuCode-Local-DAST-Prober/1.0",
      },
    },
    timeoutMs,
  )

  if (!baseRes) {
    return {
      ok: false,
      blocked: false,
      target: targetUrl.toString(),
      findings: [],
      summary: getOpenSummary([]),
      message: `[PROBE] Could not reach ${targetUrl.toString()} (timeout ${timeoutMs}ms or connection refused).`,
    }
  }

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
      source: "probe",
      createdAt: now,
      updatedAt: now,
    })
  }

  // 1. Security headers check
  const requiredHeaders: ReadonlyArray<{
    readonly header: string
    readonly ruleId: string
    readonly severity: FindingSeverity
    readonly title: string
    readonly recommendation: string
  }> = [
    {
      header: "content-security-policy",
      ruleId: "PROBE_MISSING_CSP",
      severity: "MEDIUM",
      title: "Missing Content-Security-Policy header",
      recommendation: "Add a strict Content-Security-Policy header (e.g. `default-src 'self'`) to mitigate XSS.",
    },
    {
      header: "x-content-type-options",
      ruleId: "PROBE_MISSING_XCTO",
      severity: "LOW",
      title: "Missing X-Content-Type-Options: nosniff header",
      recommendation: "Set `X-Content-Type-Options: nosniff` to prevent MIME-sniffing attacks.",
    },
    {
      header: "x-frame-options",
      ruleId: "PROBE_MISSING_XFO",
      severity: "LOW",
      title: "Missing X-Frame-Options (clickjacking protection)",
      recommendation: "Set `X-Frame-Options: DENY` (or CSP `frame-ancestors 'none'`) to prevent clickjacking.",
    },
    {
      header: "referrer-policy",
      ruleId: "PROBE_MISSING_REFERRER",
      severity: "LOW",
      title: "Missing Referrer-Policy header",
      recommendation: "Set `Referrer-Policy: strict-origin-when-cross-origin` or `no-referrer`.",
    },
  ]

  for (const h of requiredHeaders) {
    if (!baseRes.headers.get(h.header)) {
      addFinding({
        severity: h.severity,
        category: "A05:2021 Security Misconfiguration (DAST)",
        ruleId: h.ruleId,
        title: h.title,
        file: originLabel,
        lineStart: 1,
        lineEnd: 1,
        snippet: `GET ${targetUrl.pathname} -> missing header: ${h.header}`,
        description: `HTTP response from ${originLabel} omitted the ${h.header} security header.`,
        recommendation: h.recommendation,
      })
    }
  }

  // 2. Dangerous CORS check
  const acao = baseRes.headers.get("access-control-allow-origin")?.trim()
  const acac = baseRes.headers.get("access-control-allow-credentials")?.trim().toLowerCase()
  if (acao === "*" && acac === "true") {
    addFinding({
      severity: "CRITICAL",
      category: "A05:2021 Security Misconfiguration (CORS)",
      ruleId: "PROBE_CORS_WILDCARD_CREDS",
      title: "Dangerous CORS: wildcard origin '*' with Allow-Credentials: true",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `Access-Control-Allow-Origin: * | Access-Control-Allow-Credentials: true`,
      description: "Combining wildcard CORS origin with credentials allows cross-origin credentialed attacks.",
      recommendation: "Use an explicit allowlist of trusted origins instead of `*`.",
    })
  } else if (acao === EVIL_PROBE_ORIGIN) {
    addFinding({
      severity: acac === "true" ? "CRITICAL" : "HIGH",
      category: "A05:2021 Security Misconfiguration (CORS)",
      ruleId: "PROBE_CORS_ORIGIN_REFLECTION",
      title: "Dangerous CORS: arbitrary Origin header reflected verbatim",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `Origin: ${EVIL_PROBE_ORIGIN} -> ACAO: ${acao}${acac === "true" ? " (with credentials)" : ""}`,
      description: "The server echoes arbitrary Origin headers into Access-Control-Allow-Origin, bypassing Same-Origin Policy.",
      recommendation: "Validate Origin against a strict static allowlist before echoing it in CORS headers.",
    })
  }

  // 3. Cookie security flags
  for (const cookie of getSetCookies(baseRes.headers)) {
    const cookieName = cookie.split("=")[0]?.trim() || "cookie"
    const missing: string[] = []
    if (!/;\s*httponly\b/i.test(cookie)) missing.push("HttpOnly")
    if (!/;\s*samesite\s*=/i.test(cookie)) missing.push("SameSite")
    if (!/;\s*secure\b/i.test(cookie)) missing.push("Secure")
    if (missing.length > 0) {
      addFinding({
        severity: missing.includes("HttpOnly") ? "HIGH" : "MEDIUM",
        category: "A07:2021 Identification & Authentication Failures",
        ruleId: "PROBE_INSECURE_COOKIE",
        title: `Cookie "${cookieName}" missing security flag(s): ${missing.join(", ")}`,
        file: originLabel,
        lineStart: 1,
        lineEnd: 1,
        snippet: `Set-Cookie: ${cookieName}=*** (missing: ${missing.join(", ")})`,
        description: `Cookies without ${missing.join("/")} are vulnerable to XSS theft, CSRF, or cleartext interception.`,
        recommendation: "Set `HttpOnly; Secure; SameSite=Lax` (or `Strict`) on session and auth cookies.",
      })
    }
  }

  // 4. Server/stack version banner leakage
  const serverBanner = baseRes.headers.get("server")?.trim()
  const poweredBy = baseRes.headers.get("x-powered-by")?.trim()
  if (poweredBy || (serverBanner && /\d+\.\d+/.test(serverBanner))) {
    const leaked = [serverBanner ? `Server: ${serverBanner}` : "", poweredBy ? `X-Powered-By: ${poweredBy}` : ""]
      .filter(Boolean)
      .join(" | ")
    addFinding({
      severity: "LOW",
      category: "A05:2021 Information Disclosure",
      ruleId: "PROBE_SERVER_BANNER",
      title: "HTTP response leaks server/framework stack version",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: leaked.slice(0, 180),
      description: "Exposing exact runtime/framework versions helps attackers fingerprint known CVEs.",
      recommendation: "Disable `X-Powered-By` (e.g. `app.disable('x-powered-by')`) and strip detailed `Server` banners.",
    })
  }

  // 5. Traceback / debug page check on synthetic 404 + sensitive paths (parallel with 3s timeout)
  const debugProbeUrl = new URL("/__mitsucode_probe_404_check__", originLabel).toString()
  const [debugRes, ...pathResults] = await Promise.all([
    fetchWithTimeout(fetchFn, debugProbeUrl, { method: "GET" }, timeoutMs).then(async (res) => ({
      res,
      body: res ? (await res.text().catch(() => "")).slice(0, 4000) : "",
    })),
    ...SENSITIVE_PATHS.map(async (spec) => {
      const url = new URL(spec.path, originLabel).toString()
      const res = await fetchWithTimeout(fetchFn, url, { method: "GET" }, timeoutMs)
      const body = res && res.status === 200 ? (await res.text().catch(() => "")).slice(0, 4000) : ""
      return { spec, res, body }
    }),
  ])

  if (debugRes.res && STACK_TRACE_RE.test(debugRes.body)) {
    addFinding({
      severity: "HIGH",
      category: "A05:2021 Information Disclosure (Debug Mode)",
      ruleId: "PROBE_DEBUG_TRACEBACK",
      title: "Server exposes stack trace / debug page on error response",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `GET /__mitsucode_probe_404_check__ -> HTTP ${debugRes.res.status} contains stack trace`,
      description: "Returning raw stack traces or debug consoles leaks internal paths, dependencies, and secrets.",
      recommendation: "Disable debug mode in production and return sanitized generic error responses.",
    })
  }

  for (const { spec, res, body } of pathResults) {
    if (!res || res.status !== 200 || !body.trim()) continue
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
    const looksHtml = contentType.includes("text/html") || /^\s*<!doctype html|^\s*<html/i.test(body)
    if (spec.rejectHtml && looksHtml) continue
    if (spec.matchBody && !spec.matchBody.test(body)) continue

    addFinding({
      severity: spec.severity,
      category: "A01:2021 Broken Access Control / Sensitive Endpoint",
      ruleId: `PROBE_EXPOSED_${spec.path.replace(/[^A-Za-z0-9]/g, "_").replace(/^_+|_+$/g, "").toUpperCase()}`,
      title: spec.title,
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `GET ${spec.path} -> HTTP 200 (${body.length} bytes)`,
      description: `Sensitive path ${spec.path} returned HTTP 200 on ${originLabel}.`,
      recommendation: `Restrict or disable public HTTP access to ${spec.path} before deployment.`,
    })
  }

  mergeScanResults(workspaceRoot, [originLabel], findings, "probe")
  const summary = getOpenSummary(findings)
  const message =
    findings.length === 0
      ? `[PROBE] ${originLabel} — Clean (0 issues) [LOCAL DAST · 0 tokens].`
      : `[PROBE] ${originLabel} — Found ${findings.length} issue(s) (${summary.critical} CRIT, ${summary.high} HIGH, ${summary.medium} MED, ${summary.low} LOW) [0 tokens] — press ctrl+f.`

  return {
    ok: true,
    blocked: false,
    target: targetUrl.toString(),
    findings,
    summary,
    message,
  }
}
