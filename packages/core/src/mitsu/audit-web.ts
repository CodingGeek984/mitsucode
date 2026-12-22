import { getOpenSummary, mergeScanResults, type OpenFindingsSummary } from "./findings-store.js"
import { createFindingId, type Finding, type FindingSeverity } from "./scanner.js"
import { checkActiveTargetScope } from "./target-scope.js"

export const AUDIT_WEB_TIMEOUT_MS = 4_000
const EVIL_CORS_ORIGIN = "https://evil.mitsucode.invalid"
const REDIRECT_CANARY = "https://example.invalid/mitsucode-redirect-check"

export interface AuditWebReport {
  readonly ok: boolean
  readonly blocked: boolean
  readonly target: string
  readonly findings: readonly Finding[]
  readonly summary: OpenFindingsSummary
  readonly message: string
}

export interface JwtInspectionIssue {
  readonly severity: FindingSeverity
  readonly ruleId: string
  readonly title: string
  readonly detail: string
}

export interface JwtInspectionReport {
  readonly ok: boolean
  readonly header?: Record<string, unknown>
  readonly payload?: Record<string, unknown>
  readonly alg?: string
  readonly expiresAt?: string
  readonly expired?: boolean
  readonly issues: readonly JwtInspectionIssue[]
  readonly message: string
}

const SENSITIVE_JWT_KEYS = [
  "password",
  "passwd",
  "pwd",
  "secret",
  "api_key",
  "apikey",
  "private_key",
  "privatekey",
  "ssn",
  "credit_card",
  "creditcard",
  "cvv",
  "pin",
]

const EXPOSED_ENDPOINTS: ReadonlyArray<{
  readonly path: string
  readonly severity: FindingSeverity
  readonly ruleId: string
  readonly title: string
  readonly matchBody?: RegExp
  readonly rejectHtml?: boolean
}> = [
  {
    path: "/.env",
    severity: "CRITICAL",
    ruleId: "WEB_EXPOSED_ENV",
    title: "Exposed /.env configuration file",
    matchBody: /^[A-Z0-9_]{2,}\s*=/m,
    rejectHtml: true,
  },
  {
    path: "/.git/HEAD",
    severity: "CRITICAL",
    ruleId: "WEB_EXPOSED_GIT",
    title: "Exposed /.git/HEAD repository metadata",
    matchBody: /^(?:ref:\s*refs\/|[0-9a-f]{40})/i,
    rejectHtml: true,
  },
  {
    path: "/config.json",
    severity: "HIGH",
    ruleId: "WEB_EXPOSED_CONFIG_JSON",
    title: "Exposed /config.json file",
    matchBody: /^\s*\{/,
    rejectHtml: true,
  },
  {
    path: "/backup.zip",
    severity: "CRITICAL",
    ruleId: "WEB_EXPOSED_BACKUP_ZIP",
    title: "Exposed /backup.zip archive",
    rejectHtml: true,
  },
  {
    path: "/phpinfo.php",
    severity: "HIGH",
    ruleId: "WEB_EXPOSED_PHPINFO",
    title: "Exposed /phpinfo.php diagnostic page",
    matchBody: /phpinfo\(\)|PHP Version/i,
  },
  {
    path: "/server-status",
    severity: "MEDIUM",
    ruleId: "WEB_EXPOSED_SERVER_STATUS",
    title: "Exposed /server-status diagnostics endpoint",
    matchBody: /Apache Server Status|Total accesses|Server Version/i,
  },
  {
    path: "/.DS_Store",
    severity: "LOW",
    ruleId: "WEB_EXPOSED_DS_STORE",
    title: "Exposed /.DS_Store macOS directory metadata",
    rejectHtml: true,
  },
  {
    path: "/swagger",
    severity: "MEDIUM",
    ruleId: "WEB_EXPOSED_SWAGGER",
    title: "Exposed /swagger API documentation",
    matchBody: /swagger|openapi|api-docs/i,
  },
  {
    path: "/openapi.json",
    severity: "MEDIUM",
    ruleId: "WEB_EXPOSED_OPENAPI",
    title: "Exposed /openapi.json API schema",
    matchBody: /"openapi"\s*:|"swagger"\s*:/i,
    rejectHtml: true,
  },
  {
    path: "/actuator",
    severity: "HIGH",
    ruleId: "WEB_EXPOSED_ACTUATOR",
    title: "Exposed Spring Boot /actuator endpoint",
    matchBody: /"_links"|actuator|health|env/i,
    rejectHtml: true,
  },
  {
    path: "/metrics",
    severity: "MEDIUM",
    ruleId: "WEB_EXPOSED_METRICS",
    title: "Exposed /metrics Prometheus/runtime metrics endpoint",
    matchBody: /^#\s*(?:HELP|TYPE)\s+[a-zA-Z_:]/m,
    rejectHtml: true,
  },
]

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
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

function decodeBase64UrlJson(segment: string): Record<string, unknown> | undefined {
  try {
    const normalized = segment.replace(/-/g, "+").replace(/_/g, "/")
    const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4))
    const decoded = Buffer.from(normalized + pad, "base64").toString("utf8")
    const parsed = JSON.parse(decoded) as unknown
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return undefined
  } catch {
    return undefined
  }
}

export function inspectJwt(rawToken: string, workspaceRoot?: string): JwtInspectionReport {
  const token = rawToken.trim().replace(/^Bearer\s+/i, "")
  const parts = token.split(".")
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    return {
      ok: false,
      issues: [],
      message: "Invalid JWT format. Expected 3 dot-separated Base64URL segments (header.payload.signature).",
    }
  }

  const header = decodeBase64UrlJson(parts[0])
  const payload = decodeBase64UrlJson(parts[1])
  if (!header || !payload) {
    return {
      ok: false,
      issues: [],
      message: "Failed to decode JWT header or payload JSON.",
    }
  }

  const issues: JwtInspectionIssue[] = []
  const alg = typeof header.alg === "string" ? header.alg : undefined

  if (!alg || alg.toLowerCase() === "none") {
    issues.push({
      severity: "CRITICAL",
      ruleId: "JWT_ALG_NONE",
      title: `Insecure JWT algorithm: "${alg ?? "missing"}"`,
      detail: "Tokens with alg=none or missing alg bypass signature verification if accepted by the server.",
    })
  } else if (alg.toUpperCase() === "HS256" && !parts[2]) {
    issues.push({
      severity: "CRITICAL",
      ruleId: "JWT_EMPTY_SIGNATURE",
      title: "JWT has empty signature segment",
      detail: "The signature segment is empty; verify server rejects unsigned tokens.",
    })
  }

  let expiresAt: string | undefined
  let expired: boolean | undefined
  if (typeof payload.exp !== "number") {
    issues.push({
      severity: "HIGH",
      ruleId: "JWT_MISSING_EXP",
      title: "JWT missing expiration (`exp`) claim",
      detail: "Tokens without an `exp` claim remain valid indefinitely unless explicitly revoked.",
    })
  } else {
    const expMs = payload.exp * 1000
    expiresAt = new Date(expMs).toISOString()
    expired = expMs < Date.now()
    if (expired) {
      issues.push({
        severity: "LOW",
        ruleId: "JWT_EXPIRED",
        title: `JWT is expired (${expiresAt})`,
        detail: "Confirm the server strictly rejects expired tokens.",
      })
    } else if (expMs - Date.now() > 30 * 24 * 60 * 60 * 1000) {
      issues.push({
        severity: "MEDIUM",
        ruleId: "JWT_LONG_TTL",
        title: "JWT has excessively long expiration (> 30 days)",
        detail: `Token expires at ${expiresAt}. Prefer short-lived access tokens with refresh token rotation.`,
      })
    }
  }

  const foundSensitive = Object.keys(payload).filter((key) => {
    const lower = key.toLowerCase()
    return SENSITIVE_JWT_KEYS.some((s) => lower === s || lower.includes(s))
  })
  if (foundSensitive.length > 0) {
    issues.push({
      severity: "HIGH",
      ruleId: "JWT_SENSITIVE_PAYLOAD_FIELDS",
      title: `Sensitive fields present in unencrypted JWT payload: ${foundSensitive.join(", ")}`,
      detail: "JWT payloads are Base64URL-encoded (not encrypted) and readable by anyone holding the token.",
    })
  }

  if (workspaceRoot && issues.some((i) => i.severity === "CRITICAL" || i.severity === "HIGH")) {
    const now = new Date().toISOString()
    const toStore: Finding[] = issues
      .filter((i) => i.severity === "CRITICAL" || i.severity === "HIGH")
      .map((i) => ({
        id: createFindingId("jwt-inspector", i.ruleId, i.title),
        severity: i.severity,
        category: "A07:2021 Identification and Authentication Failures (JWT)",
        ruleId: i.ruleId,
        title: i.title,
        file: "jwt-token",
        lineStart: 1,
        lineEnd: 1,
        snippet: `alg=${alg ?? "missing"} exp=${expiresAt ?? "missing"} keys=[${Object.keys(payload).join(",")}]`,
        description: i.detail,
        recommendation: "Enforce strong asymmetric or high-entropy HMAC algorithms, require short `exp`, and keep secrets out of JWT claims.",
        status: "OPEN",
        source: "web",
        createdAt: now,
        updatedAt: now,
      }))
    mergeScanResults(workspaceRoot, ["jwt-token"], toStore, "web")
  }

  const issueSummary =
    issues.length === 0
      ? "0 issues"
      : `${issues.length} issue(s): ${issues.map((i) => `[${i.severity}] ${i.ruleId}`).join(", ")}`

  return {
    ok: true,
    header,
    payload,
    alg,
    expiresAt,
    expired,
    issues,
    message: `[JWT] alg=${alg ?? "none"} · exp=${expiresAt ?? "none"}${expired ? " (EXPIRED)" : ""} · claims=${Object.keys(payload).join(",") || "none"} · ${issueSummary}`,
  }
}

export async function runAuditWeb(
  workspaceRoot: string,
  rawUrl: string,
  options?: {
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
  },
): Promise<AuditWebReport> {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return {
      ok: false,
      blocked: true,
      target: rawUrl,
      findings: [],
      summary: getOpenSummary([]),
      message: "Usage: /pentest <url> — allowed only for localhost or targets explicitly added via `/scope add`.",
    }
  }

  const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  let targetUrl: URL
  try {
    targetUrl = new URL(normalized)
  } catch {
    return {
      ok: false,
      blocked: true,
      target: rawUrl,
      findings: [],
      summary: getOpenSummary([]),
      message: `[GUARD] Invalid URL "${rawUrl}".`,
    }
  }

  const scopeDecision = checkActiveTargetScope(workspaceRoot, targetUrl.toString())
  if (!scopeDecision.allowed) {
    return {
      ok: false,
      blocked: true,
      target: targetUrl.toString(),
      findings: [],
      summary: getOpenSummary([]),
      message: scopeDecision.reason,
    }
  }

  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? AUDIT_WEB_TIMEOUT_MS
  const originLabel = `${targetUrl.protocol}//${targetUrl.host}`
  const now = new Date().toISOString()

  const baseRes = await fetchWithTimeout(
    fetchFn,
    targetUrl.toString(),
    {
      method: "GET",
      headers: {
        Origin: EVIL_CORS_ORIGIN,
        "User-Agent": "MitsuCode-Web-Auditor/1.0",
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
      message: `[PENTEST] Could not reach ${targetUrl.toString()} (timeout ${timeoutMs}ms or connection refused).`,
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
      source: "web",
      createdAt: now,
      updatedAt: now,
    })
  }

  // 1. Security headers
  const headerChecks: ReadonlyArray<{
    readonly header: string
    readonly ruleId: string
    readonly severity: FindingSeverity
    readonly title: string
    readonly rec: string
    readonly httpsOnly?: boolean
  }> = [
    {
      header: "content-security-policy",
      ruleId: "WEB_MISSING_CSP",
      severity: "MEDIUM",
      title: "Missing Content-Security-Policy header",
      rec: "Set a restrictive Content-Security-Policy (e.g. `default-src 'self'`).",
    },
    {
      header: "strict-transport-security",
      ruleId: "WEB_MISSING_HSTS",
      severity: "MEDIUM",
      title: "Missing Strict-Transport-Security (HSTS) header",
      rec: "Set `Strict-Transport-Security: max-age=31536000; includeSubDomains` on HTTPS responses.",
      httpsOnly: true,
    },
    {
      header: "x-content-type-options",
      ruleId: "WEB_MISSING_XCTO",
      severity: "LOW",
      title: "Missing X-Content-Type-Options: nosniff",
      rec: "Set `X-Content-Type-Options: nosniff`.",
    },
    {
      header: "x-frame-options",
      ruleId: "WEB_MISSING_XFO",
      severity: "LOW",
      title: "Missing X-Frame-Options header",
      rec: "Set `X-Frame-Options: DENY` or CSP `frame-ancestors 'none'`.",
    },
    {
      header: "referrer-policy",
      ruleId: "WEB_MISSING_REFERRER",
      severity: "LOW",
      title: "Missing Referrer-Policy header",
      rec: "Set `Referrer-Policy: strict-origin-when-cross-origin`.",
    },
  ]

  for (const check of headerChecks) {
    if (check.httpsOnly && targetUrl.protocol !== "https:") continue
    if (!baseRes.headers.get(check.header)) {
      const repro = `curl -sI ${shellQuote(targetUrl.toString())}`
      addFinding({
        severity: check.severity,
        category: "A05:2021 Security Misconfiguration (Web)",
        ruleId: check.ruleId,
        title: check.title,
        file: originLabel,
        lineStart: 1,
        lineEnd: 1,
        snippet: `GET ${targetUrl.pathname} -> missing ${check.header}`,
        description: `${originLabel} response omitted security header ${check.header}.`,
        recommendation: check.rec,
        reproCommand: repro,
      })
    }
  }

  // 2. CORS checks
  const acao = baseRes.headers.get("access-control-allow-origin")?.trim()
  const acac = baseRes.headers.get("access-control-allow-credentials")?.trim().toLowerCase()
  if (acao === "*" && acac === "true") {
    addFinding({
      severity: "CRITICAL",
      category: "A05:2021 Security Misconfiguration (CORS)",
      ruleId: "WEB_CORS_WILDCARD_CREDS",
      title: "CORS wildcard '*' combined with Allow-Credentials: true",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: "Access-Control-Allow-Origin: * + Access-Control-Allow-Credentials: true",
      description: "Wildcard CORS with credentials allows cross-origin authenticated data access.",
      recommendation: "Replace `*` with a strict static allowlist of trusted origins.",
      reproCommand: `curl -sI -H ${shellQuote(`Origin: ${EVIL_CORS_ORIGIN}`)} ${shellQuote(targetUrl.toString())}`,
    })
  } else if (acao === EVIL_CORS_ORIGIN) {
    addFinding({
      severity: acac === "true" ? "CRITICAL" : "HIGH",
      category: "A05:2021 Security Misconfiguration (CORS)",
      ruleId: "WEB_CORS_ORIGIN_REFLECTION",
      title: "CORS reflects arbitrary Origin header",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `Origin: ${EVIL_CORS_ORIGIN} -> ACAO: ${acao}${acac === "true" ? " (Allow-Credentials: true)" : ""}`,
      description: "The endpoint reflects untrusted Origin headers into Access-Control-Allow-Origin.",
      recommendation: "Validate Origin against an explicit server-side allowlist.",
      reproCommand: `curl -sI -H ${shellQuote(`Origin: ${EVIL_CORS_ORIGIN}`)} ${shellQuote(targetUrl.toString())}`,
    })
  }

  // 3. Cookie flags
  for (const cookie of getSetCookies(baseRes.headers)) {
    const name = cookie.split("=")[0]?.trim() || "cookie"
    const missing: string[] = []
    if (!/;\s*httponly\b/i.test(cookie)) missing.push("HttpOnly")
    if (!/;\s*samesite\s*=/i.test(cookie)) missing.push("SameSite")
    if (!/;\s*secure\b/i.test(cookie)) missing.push("Secure")
    if (missing.length > 0) {
      addFinding({
        severity: missing.includes("HttpOnly") ? "HIGH" : "MEDIUM",
        category: "A05:2021 Security Misconfiguration (Cookies)",
        ruleId: "WEB_INSECURE_COOKIE_FLAGS",
        title: `Cookie "${name}" missing security flags: ${missing.join(", ")}`,
        file: originLabel,
        lineStart: 1,
        lineEnd: 1,
        snippet: `Set-Cookie: ${name}=<redacted> (missing ${missing.join(", ")})`,
        description: `Cookie "${name}" omits ${missing.join(", ")}, weakening XSS/CSRF/MITM defenses.`,
        recommendation: "Set `HttpOnly; Secure; SameSite=Lax` (or `Strict`) on session cookies.",
        reproCommand: `curl -sI ${shellQuote(targetUrl.toString())} | grep -i set-cookie`,
      })
    }
  }

  // 4. HTTP methods check (OPTIONS, TRACE, PUT, DELETE)
  const optionsRes = await fetchWithTimeout(fetchFn, targetUrl.toString(), { method: "OPTIONS" }, timeoutMs)
  const allowHeader = optionsRes?.headers.get("allow") ?? optionsRes?.headers.get("access-control-allow-methods") ?? ""
  const dangerousMethods = ["TRACE", "PUT", "DELETE"].filter((m) => new RegExp(`\\b${m}\\b`, "i").test(allowHeader))
  if (dangerousMethods.length > 0) {
    addFinding({
      severity: dangerousMethods.includes("TRACE") ? "HIGH" : "MEDIUM",
      category: "A05:2021 Security Misconfiguration (HTTP Methods)",
      ruleId: "WEB_DANGEROUS_HTTP_METHODS",
      title: `Potentially unsafe HTTP methods advertised: ${dangerousMethods.join(", ")}`,
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `OPTIONS ${targetUrl.pathname} -> Allow: ${allowHeader}`,
      description: `The server advertises ${dangerousMethods.join(", ")} in OPTIONS response headers.`,
      recommendation: "Disable TRACE and restrict PUT/DELETE strictly to authenticated endpoints that require them.",
      reproCommand: `curl -sI -X OPTIONS ${shellQuote(targetUrl.toString())}`,
    })
  }

  const traceRes = await fetchWithTimeout(fetchFn, targetUrl.toString(), { method: "TRACE" }, timeoutMs)
  if (traceRes && traceRes.status === 200) {
    addFinding({
      severity: "HIGH",
      category: "A05:2021 Security Misconfiguration (HTTP Methods)",
      ruleId: "WEB_TRACE_ENABLED",
      title: "HTTP TRACE method is enabled (200 OK)",
      file: originLabel,
      lineStart: 1,
      lineEnd: 1,
      snippet: `TRACE ${targetUrl.pathname} -> HTTP 200`,
      description: "HTTP TRACE echoes request headers back and can enable Cross-Site Tracing (XST).",
      recommendation: "Disable the TRACE HTTP method in the web server / reverse proxy.",
      reproCommand: `curl -sI -X TRACE ${shellQuote(targetUrl.toString())}`,
    })
  }

  // 5. Exposed service/sensitive endpoints
  await Promise.all(
    EXPOSED_ENDPOINTS.map(async (ep) => {
      const epUrl = `${originLabel}${ep.path}`
      const res = await fetchWithTimeout(fetchFn, epUrl, { method: "GET" }, timeoutMs)
      if (!res || res.status < 200 || res.status >= 300) return
      const contentType = res.headers.get("content-type")?.toLowerCase() ?? ""
      if (ep.rejectHtml && contentType.includes("text/html")) return
      const body = (await res.text().catch(() => "")).slice(0, 8192)
      if (ep.matchBody && !ep.matchBody.test(body)) return
      addFinding({
        severity: ep.severity,
        category: "A05:2021 Security Misconfiguration (Exposed Endpoint)",
        ruleId: ep.ruleId,
        title: ep.title,
        file: epUrl,
        lineStart: 1,
        lineEnd: 1,
        snippet: `GET ${ep.path} -> HTTP ${res.status} (${contentType || "unknown"})`,
        description: `Endpoint ${epUrl} is publicly accessible and returned sensitive/service content.`,
        recommendation: `Block external access to ${ep.path} at the reverse proxy or remove it from webroot.`,
        reproCommand: `curl -i ${shellQuote(epUrl)}`,
      })
    }),
  )

  // 6. GraphQL introspection check
  const graphqlUrl = `${originLabel}/graphql`
  const gqlRes = await fetchWithTimeout(
    fetchFn,
    graphqlUrl,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ __schema { queryType { name } } }" }),
    },
    timeoutMs,
  )
  if (gqlRes && gqlRes.status === 200) {
    const gqlBody = (await gqlRes.text().catch(() => "")).slice(0, 8192)
    if (/"__schema"\s*:/.test(gqlBody)) {
      addFinding({
        severity: "MEDIUM",
        category: "A05:2021 Security Misconfiguration (GraphQL)",
        ruleId: "WEB_GRAPHQL_INTROSPECTION",
        title: "GraphQL introspection enabled on /graphql",
        file: graphqlUrl,
        lineStart: 1,
        lineEnd: 1,
        snippet: `POST /graphql -> HTTP 200 (__schema returned)`,
        description: "GraphQL introspection exposes the full API schema to unauthenticated callers.",
        recommendation: "Disable GraphQL introspection in production environments.",
        reproCommand: `curl -sS -X POST -H 'Content-Type: application/json' -d '{"query":"{ __schema { queryType { name } } }"}' ${shellQuote(graphqlUrl)}`,
      })
    }
  }

  // 7. Open redirect parameter check (?next=, ?redirect=, ?url=)
  for (const param of ["next", "redirect", "url"] as const) {
    const redirUrl = `${originLabel}${targetUrl.pathname}?${param}=${encodeURIComponent(REDIRECT_CANARY)}`
    const redirRes = await fetchWithTimeout(fetchFn, redirUrl, { method: "GET" }, timeoutMs)
    if (redirRes && redirRes.status >= 300 && redirRes.status < 400) {
      const location = redirRes.headers.get("location") ?? ""
      if (location.startsWith(REDIRECT_CANARY)) {
        addFinding({
          severity: "HIGH",
          category: "A01:2021 Broken Access Control (Open Redirect)",
          ruleId: "WEB_OPEN_REDIRECT",
          title: `Unvalidated open redirect via ?${param}= parameter`,
          file: originLabel,
          lineStart: 1,
          lineEnd: 1,
          snippet: `GET ${targetUrl.pathname}?${param}=${REDIRECT_CANARY} -> ${redirRes.status} Location: ${location}`,
          description: `The server redirected directly to an external URL supplied in ?${param}=.`,
          recommendation: "Allow only relative paths or explicitly allowlisted origins in redirect parameters.",
          reproCommand: `curl -sI ${shellQuote(redirUrl)} | grep -i location`,
        })
        break
      }
    }
  }

  // 8. X-Forwarded-Host header reflection check
  const xfhRes = await fetchWithTimeout(
    fetchFn,
    targetUrl.toString(),
    {
      method: "GET",
      headers: { "X-Forwarded-Host": "evil.mitsucode.invalid" },
    },
    timeoutMs,
  )
  if (xfhRes) {
    const loc = xfhRes.headers.get("location") ?? ""
    if (loc.includes("evil.mitsucode.invalid")) {
      addFinding({
        severity: "MEDIUM",
        category: "A05:2021 Security Misconfiguration (Host Header)",
        ruleId: "WEB_X_FORWARDED_HOST_REFLECTION",
        title: "Untrusted X-Forwarded-Host header reflected in Location redirect",
        file: originLabel,
        lineStart: 1,
        lineEnd: 1,
        snippet: `X-Forwarded-Host: evil.mitsucode.invalid -> Location: ${loc}`,
        description: "Trusting arbitrary X-Forwarded-Host headers enables host header poisoning in redirects and links.",
        recommendation: "Configure trusted proxy hops and validate Host / X-Forwarded-Host against configured domains.",
        reproCommand: `curl -sI -H 'X-Forwarded-Host: evil.mitsucode.invalid' ${shellQuote(targetUrl.toString())}`,
      })
    }
  }

  const merged = mergeScanResults(workspaceRoot, [originLabel], findings, "web")
  const summary = getOpenSummary(merged.findings)
  const message =
    findings.length === 0
      ? `[PENTEST] ${originLabel} passed all web/API pentest checks (0 findings).`
      : `[PENTEST] ${originLabel}: ${findings.length} finding(s) saved to ctrl+f (CRIT:${summary.critical} HIGH:${summary.high} MED:${summary.medium} LOW:${summary.low}).`

  return {
    ok: true,
    blocked: false,
    target: targetUrl.toString(),
    findings,
    summary,
    message,
  }
}
