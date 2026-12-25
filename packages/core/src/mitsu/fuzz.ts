import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { addAuditSessionNote, upsertAuditHost } from "./audit-state.js"
import { mergeScanResults } from "./findings-store.js"
import { createFindingId, type Finding } from "./scanner.js"
import { checkActiveTargetScope, extractTargetHost } from "./target-scope.js"

export const DEFAULT_FUZZ_CONCURRENCY = 20
export const MAX_FUZZ_CONCURRENCY = 100
export const DEFAULT_FUZZ_TIMEOUT_MS = 5_000

export type BuiltinWordlistName = "common" | "api" | "files" | "params" | "headers"

export const BUILTIN_WORDLISTS: Readonly<Record<BuiltinWordlistName, readonly string[]>> = {
  common: [
    "admin", "administrator", "login", "logout", "signin", "signup", "register", "auth", "oauth", "sso",
    "dashboard", "panel", "console", "portal", "manage", "management", "settings", "config", "configuration",
    "api", "api/v1", "api/v2", "graphql", "graphiql", "playground", "swagger", "swagger-ui", "swagger.json",
    "openapi.json", "docs", "redoc", "health", "healthz", "ready", "readyz", "live", "livez", "status",
    "metrics", "prometheus", "debug", "trace", "info", "version", "ping", "test", "dev", "staging",
    "internal", "private", "secret", "hidden", "backup", "backups", "bak", "old", "archive", "dump",
    "db", "database", "sql", "phpmyadmin", "adminer", "uploads", "upload", "files", "media", "static",
    "assets", "public", "downloads", "export", "import", "reports", "logs", "log", "audit", "events",
    "users", "user", "accounts", "account", "profile", "me", "roles", "permissions", "tokens", "keys",
    "webhooks", "webhook", "callback", "callbacks", "jobs", "queue", "workers", "cron", "tasks", "search",
    "query", "filter", "proxy", "redirect", "render", "preview", "download", "view", "edit", "delete",
    "create", "update", "reset", "forgot", "verify", "confirm", "activate", "invite", "billing", "payments",
    "checkout", "orders", "invoices", "subscriptions", "plans", "support", "help", "feedback", "contact",
    "about", "terms", "privacy", "security", "robots.txt", "sitemap.xml", "favicon.ico", ".well-known",
    ".well-known/security.txt", ".well-known/openid-configuration", "actuator", "actuator/health",
    "actuator/env", "actuator/metrics", "server-status", "server-info", "wp-admin", "wp-login.php",
    "xmlrpc.php", "cgi-bin", "shell", "cmd", "exec", "eval", "phpinfo.php",
  ],
  api: [
    "v1", "v2", "v3", "v1/users", "v1/auth", "v1/login", "v1/token", "v1/refresh", "v1/me", "v1/admin",
    "v1/config", "v1/settings", "v1/health", "v1/status", "v1/metrics", "v1/keys", "v1/secrets", "v1/files",
    "v1/uploads", "v1/export", "v1/search", "v1/graphql", "v1/webhooks", "v1/events", "v1/logs", "v1/audit",
    "v1/orders", "v1/payments", "v1/billing", "v1/accounts", "v1/roles", "v1/permissions", "v1/sessions",
    "v2/users", "v2/auth", "v2/login", "v2/token", "v2/me", "v2/admin", "v2/health", "v2/status", "v2/graphql",
    "api/users", "api/auth", "api/login", "api/logout", "api/register", "api/token", "api/me", "api/admin",
    "api/config", "api/debug", "api/health", "api/status", "api/metrics", "api/keys", "api/files", "api/upload",
    "api/search", "api/export", "api/import", "api/webhooks", "api/internal", "api/private", "api/swagger.json",
    "api/openapi.json", "api/docs", "rest", "rpc", "jsonrpc", "trpc", "graphql", "gql", "query", "mutation",
    "internal/health", "internal/metrics", "internal/config", "internal/debug", "internal/users", "internal/admin",
    "oauth/token", "oauth/authorize", "oauth/revoke", "oauth/introspect", "auth/login", "auth/register",
    "auth/refresh", "auth/logout", "auth/verify", "auth/reset", "auth/sso", "auth/callback", "session",
    "sessions", "whoami", "profile", "account", "tenants", "workspaces", "projects",
  ],
  files: [
    ".env", ".env.local", ".env.production", ".env.development", ".env.staging", ".env.bak", ".env.old",
    ".git/HEAD", ".git/config", ".git/index", ".gitignore", ".svn/entries", ".hg/hgrc", ".DS_Store",
    ".htaccess", ".htpasswd", "robots.txt", "sitemap.xml", "crossdomain.xml", "clientaccesspolicy.xml",
    "security.txt", ".well-known/security.txt", "package.json", "package-lock.json", "bun.lock",
    "yarn.lock", "composer.json", "requirements.txt", "Pipfile", "pyproject.toml", "go.mod", "Cargo.toml",
    "Gemfile", "pom.xml", "build.gradle", "Dockerfile", "docker-compose.yml", "docker-compose.yaml",
    ".dockerignore", "Makefile", "Procfile", "vercel.json", "netlify.toml", "firebase.json", "tsconfig.json",
    "config.json", "config.yml", "config.yaml", "config.php", "config.js", "settings.json", "settings.py",
    "application.yml", "application.properties", "appsettings.json", "web.config", "secrets.json",
    "credentials.json", "service-account.json", "id_rsa", "id_rsa.pub", "private.key", "server.key",
    "backup.zip", "backup.tar.gz", "backup.sql", "dump.sql", "database.sql", "db.sqlite", "db.sqlite3",
    "app.log", "error.log", "access.log", "debug.log", "phpinfo.php", "info.php", "test.php",
    "swagger.json", "openapi.json", "schema.graphql", "manifest.json", "humans.txt",
  ],
  params: [
    "id", "user_id", "uid", "account_id", "org_id", "tenant_id", "project_id", "item_id", "order_id",
    "debug", "admin", "test", "dev", "verbose", "trace", "mode", "role", "is_admin", "staff", "internal",
    "redirect", "redirect_uri", "return", "return_to", "next", "url", "target", "dest", "continue", "goto",
    "callback", "jsonp", "file", "filename", "path", "filepath", "dir", "folder", "page", "template", "view",
    "include", "load", "src", "source", "doc", "document", "download", "export", "format", "type", "output",
    "q", "query", "search", "s", "keyword", "filter", "sort", "order", "limit", "offset", "cursor", "fields",
    "token", "api_key", "apikey", "key", "secret", "access_token", "auth", "session", "jwt", "code", "state",
    "email", "username", "user", "name", "password", "pass", "cmd", "exec", "command", "host", "port",
  ],
  headers: [
    "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port", "X-Real-IP",
    "X-Client-IP", "X-Originating-IP", "X-Remote-IP", "X-Remote-Addr", "True-Client-IP", "CF-Connecting-IP",
    "X-Original-URL", "X-Rewrite-URL", "X-Custom-IP-Authorization", "X-Host", "X-HTTP-Method-Override",
    "X-Method-Override", "X-Original-Method", "X-Requested-With", "X-Debug", "X-Admin", "X-Internal",
    "X-Api-Key", "X-Auth-Token", "X-Bypass", "Forwarded", "Client-IP", "Via", "Referer", "Origin",
  ],
}

export interface FuzzOptions {
  readonly url: string
  readonly wordlist?: string
  readonly method?: string
  readonly headers?: Record<string, string>
  readonly body?: string
  readonly concurrency?: number
  readonly timeoutMs?: number
  readonly matchCodes?: readonly number[]
  readonly filterCodes?: readonly number[]
  readonly filterSize?: number
  readonly followRedirects?: boolean
  readonly calibrate?: boolean
  readonly workspaceRoot?: string
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
}

export interface FuzzHit {
  readonly word: string
  readonly url: string
  readonly status: number
  readonly size: number
  readonly words: number
  readonly location?: string
  readonly durationMs: number
  readonly curlRepro: string
}

export interface Soft404Baseline {
  readonly status: number
  readonly avgSize: number
  readonly avgWords: number
  readonly location?: string
}

export interface FuzzResult {
  readonly ok: boolean
  readonly blockedByScope?: boolean
  readonly targetUrl: string
  readonly totalTested: number
  readonly filteredByCalibration: number
  readonly baseline: Soft404Baseline | null
  readonly hits: readonly FuzzHit[]
  readonly durationMs: number
  readonly message: string
}

export function loadFuzzWordlist(spec = "builtin:common", workspaceRoot = process.cwd()): {
  readonly ok: boolean
  readonly words: readonly string[]
  readonly label: string
  readonly error?: string
} {
  const trimmed = spec.trim() || "builtin:common"
  if (trimmed.startsWith("builtin:")) {
    const key = trimmed.slice("builtin:".length).toLowerCase() as BuiltinWordlistName
    const list = BUILTIN_WORDLISTS[key]
    if (!list) {
      return {
        ok: false,
        words: [],
        label: trimmed,
        error: `Unknown builtin wordlist '${key}'. Available: ${Object.keys(BUILTIN_WORDLISTS).join(", ")}`,
      }
    }
    return { ok: true, words: list, label: trimmed }
  }

  const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(workspaceRoot, trimmed)
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return { ok: false, words: [], label: trimmed, error: `Wordlist file not found: ${resolved}` }
  }
  const raw = fs.readFileSync(resolved, "utf8")
  const words = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"))
  return { ok: true, words, label: path.basename(resolved) }
}

function applyFuzzMarker(
  baseUrl: string,
  headers: Record<string, string>,
  body: string | undefined,
  word: string,
): { readonly url: string; readonly headers: Record<string, string>; readonly body?: string } {
  const hasInUrl = baseUrl.includes("FUZZ")
  const hasInHeaders = Object.entries(headers).some(([k, v]) => k.includes("FUZZ") || v.includes("FUZZ"))
  const hasInBody = Boolean(body?.includes("FUZZ"))

  const encoded = encodeURIComponent(word).replace(/%2F/gi, "/")
  const url = hasInUrl
    ? baseUrl.replaceAll("FUZZ", encoded)
    : !hasInHeaders && !hasInBody
      ? `${baseUrl.replace(/\/+$/, "")}/${encoded.replace(/^\/+/, "")}`
      : baseUrl

  const nextHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    nextHeaders[k.replaceAll("FUZZ", word)] = v.replaceAll("FUZZ", word)
  }
  const nextBody = body ? body.replaceAll("FUZZ", word) : undefined
  return { url, headers: nextHeaders, body: nextBody }
}

function countWords(text: string): number {
  const trimmed = text.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

function isSoft404Match(
  status: number,
  size: number,
  words: number,
  location: string | undefined,
  baseline: Soft404Baseline | null,
): boolean {
  if (!baseline) return false
  if (status !== baseline.status) return false
  if (baseline.location && location && location === baseline.location) return true
  const sizeTol = Math.max(12, Math.ceil(baseline.avgSize * 0.05))
  const wordsTol = Math.max(3, Math.ceil(baseline.avgWords * 0.08))
  return Math.abs(size - baseline.avgSize) <= sizeTol && Math.abs(words - baseline.avgWords) <= wordsTol
}

function buildCurlRepro(method: string, url: string, headers: Record<string, string>, body?: string): string {
  const parts = ["curl", "-i", "-X", method]
  for (const [k, v] of Object.entries(headers)) {
    parts.push("-H", `'${k}: ${v.replace(/'/g, "'\\''")}'`)
  }
  if (body) parts.push("-d", `'${body.replace(/'/g, "'\\''")}'`)
  parts.push(`'${url}'`)
  return parts.join(" ")
}

export async function runFuzzer(options: FuzzOptions): Promise<FuzzResult> {
  const started = Date.now()
  const root = path.resolve(options.workspaceRoot ?? process.cwd())
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const method = (options.method ?? "GET").toUpperCase()
  const baseHeaders = options.headers ?? {}
  const timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_FUZZ_TIMEOUT_MS)
  const concurrency = Math.max(1, Math.min(MAX_FUZZ_CONCURRENCY, options.concurrency ?? DEFAULT_FUZZ_CONCURRENCY))

  const probeUrl = options.url.replaceAll("FUZZ", "test")
  const scope = checkActiveTargetScope(root, probeUrl)
  if (!scope.allowed) {
    return {
      ok: false,
      blockedByScope: true,
      targetUrl: options.url,
      totalTested: 0,
      filteredByCalibration: 0,
      baseline: null,
      hits: [],
      durationMs: Date.now() - started,
      message: `GUARD/Scope blocked /fuzz on ${options.url}: ${scope.reason}. Run \`/scope add <target>\` to authorize.`,
    }
  }

  const wl = loadFuzzWordlist(options.wordlist, root)
  if (!wl.ok) {
    return {
      ok: false,
      targetUrl: options.url,
      totalTested: 0,
      filteredByCalibration: 0,
      baseline: null,
      hits: [],
      durationMs: Date.now() - started,
      message: wl.error ?? "Failed to load wordlist.",
    }
  }

  const matchCodes = new Set(options.matchCodes ?? [200, 201, 202, 204, 301, 302, 307, 308, 401, 403, 405, 500])
  const filterCodes = new Set(options.filterCodes ?? [404])

  // Auto-calibration against 2 random non-existent paths to filter Soft-404 / SPA catch-all
  let baseline: Soft404Baseline | null = null
  if (options.calibrate !== false) {
    const samples: Array<{ status: number; size: number; words: number; location?: string }> = []
    for (let i = 0; i < 2; i++) {
      const randWord = `mitsu_calib_${crypto.randomBytes(5).toString("hex")}`
      const req = applyFuzzMarker(options.url, baseHeaders, options.body, randWord)
      try {
        const res = await fetchFn(req.url, {
          method,
          headers: req.headers,
          body: method !== "GET" && method !== "HEAD" ? req.body : undefined,
          redirect: options.followRedirects ? "follow" : "manual",
          signal: options.signal ?? AbortSignal.timeout(timeoutMs),
        })
        const text = await res.text()
        samples.push({
          status: res.status,
          size: Buffer.byteLength(text, "utf8"),
          words: countWords(text),
          location: res.headers.get("location") ?? undefined,
        })
      } catch {
        // ignore failed calibration sample
      }
    }
    if (samples.length === 2 && samples[0]!.status === samples[1]!.status) {
      baseline = {
        status: samples[0]!.status,
        avgSize: Math.round((samples[0]!.size + samples[1]!.size) / 2),
        avgWords: Math.round((samples[0]!.words + samples[1]!.words) / 2),
        location: samples[0]!.location === samples[1]!.location ? samples[0]!.location : undefined,
      }
    }
  }

  const hits: FuzzHit[] = []
  let cursor = 0
  let totalTested = 0
  let filteredByCalibration = 0

  const worker = async () => {
    while (cursor < wl.words.length) {
      if (options.signal?.aborted) return
      const word = wl.words[cursor++]!
      const req = applyFuzzMarker(options.url, baseHeaders, options.body, word)
      const reqStart = Date.now()
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        const onAbort = () => controller.abort()
        options.signal?.addEventListener("abort", onAbort, { once: true })
        try {
          const res = await fetchFn(req.url, {
            method,
            headers: req.headers,
            body: method !== "GET" && method !== "HEAD" ? req.body : undefined,
            redirect: options.followRedirects ? "follow" : "manual",
            signal: controller.signal,
          })
          const text = await res.text()
          totalTested++
          const size = Buffer.byteLength(text, "utf8")
          const words = countWords(text)
          const location = res.headers.get("location") ?? undefined

          if (filterCodes.has(res.status)) continue
          if (options.filterSize !== undefined && size === options.filterSize) continue
          if (isSoft404Match(res.status, size, words, location, baseline)) {
            filteredByCalibration++
            continue
          }
          if (!matchCodes.has(res.status)) continue

          hits.push({
            word,
            url: req.url,
            status: res.status,
            size,
            words,
            location,
            durationMs: Date.now() - reqStart,
            curlRepro: buildCurlRepro(method, req.url, req.headers, req.body),
          })
        } finally {
          clearTimeout(timer)
          options.signal?.removeEventListener("abort", onAbort)
        }
      } catch {
        totalTested++
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, wl.words.length)) }, () => worker()))

  // Persist discovered endpoints into Engagement State & Findings Store
  if (hits.length > 0) {
    const host = extractTargetHost(probeUrl) ?? "localhost"
    const now = new Date().toISOString()
    try {
      upsertAuditHost({ host })
      addAuditSessionNote("fuzz", `/fuzz ${options.url} (${wl.label}): ${hits.length} hit(s)`)
      const findings: Finding[] = hits.slice(0, 40).map((hit, idx) => ({
        id: createFindingId(`fuzz:${host}`, "FUZZ_ENDPOINT", `${hit.status}|${hit.url}`),
        ruleId: "FUZZ_ENDPOINT",
        category: "web-fuzz",
        severity: hit.status === 200 && /\.(env|git|sql|bak|key|log)/i.test(hit.url) ? "HIGH" : "LOW",
        title: `[FUZZ] HTTP ${hit.status} (${hit.size}B) ${hit.url}`,
        description: `Endpoint discovered by /fuzz (${hit.status}, ${hit.size}B, ${hit.words} words).`,
        recommendation: "Verify whether this endpoint should be publicly exposed and enforce auth/access controls.",
        file: `fuzz:${host}`,
        lineStart: idx + 1,
        lineEnd: idx + 1,
        snippet: hit.curlRepro.slice(0, 200),
        source: "web",
        status: "OPEN",
        createdAt: now,
        updatedAt: now,
      }))
      mergeScanResults(root, [], findings, "web")
    } catch {
      // ignore audit persistence errors
    }
  }

  const durationMs = Date.now() - started
  return {
    ok: true,
    targetUrl: options.url,
    totalTested,
    filteredByCalibration,
    baseline,
    hits,
    durationMs,
    message: `Fuzzed ${totalTested} payloads (${wl.label}) in ${durationMs}ms: ${hits.length} hit(s), ${filteredByCalibration} Soft-404 filtered.`,
  }
}

export function formatFuzzReport(result: FuzzResult): string {
  if (!result.ok) return result.message
  const lines = [
    result.message,
    ...(result.baseline
      ? [`Auto-calibration baseline: HTTP ${result.baseline.status}, ~${result.baseline.avgSize}B, ~${result.baseline.avgWords} words`]
      : []),
    "",
  ]
  if (result.hits.length === 0) {
    lines.push("No matching endpoints found.")
  } else {
    for (const h of result.hits.slice(0, 40)) {
      const loc = h.location ? ` -> ${h.location}` : ""
      lines.push(`  [${h.status}] ${String(h.size).padStart(7)}B  ${h.url}${loc}`)
    }
  }
  return lines.join("\n")
}

export function parseFuzzCommandArgs(raw: string): FuzzOptions | { readonly error: string } {
  const tokens = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  if (tokens.length === 0) {
    return { error: "Usage: /fuzz <url> [-w builtin:common|api|files|params|headers|<file>] [-X METHOD] [-H 'K: V'] [-t 20] [--mc 200,301] [--fc 404] [--fs <size>] [--no-calibrate]" }
  }
  const unquote = (s: string) => s.replace(/^["']|["']$/g, "")
  let url = ""
  let wordlist: string | undefined
  let method: string | undefined
  const headers: Record<string, string> = {}
  let body: string | undefined
  let concurrency: number | undefined
  let timeoutMs: number | undefined
  let matchCodes: number[] | undefined
  let filterCodes: number[] | undefined
  let filterSize: number | undefined
  let followRedirects = false
  let calibrate = true

  for (let i = 0; i < tokens.length; i++) {
    const t = unquote(tokens[i]!)
    if ((t === "-w" || t === "--wordlist") && tokens[i + 1]) wordlist = unquote(tokens[++i]!)
    else if ((t === "-X" || t === "--method") && tokens[i + 1]) method = unquote(tokens[++i]!)
    else if ((t === "-H" || t === "--header") && tokens[i + 1]) {
      const h = unquote(tokens[++i]!)
      const idx = h.indexOf(":")
      if (idx > 0) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim()
    } else if ((t === "-d" || t === "--data") && tokens[i + 1]) body = unquote(tokens[++i]!)
    else if ((t === "-t" || t === "--threads") && tokens[i + 1]) concurrency = Number(unquote(tokens[++i]!))
    else if (t === "--timeout" && tokens[i + 1]) timeoutMs = Number(unquote(tokens[++i]!))
    else if (t === "--mc" && tokens[i + 1]) matchCodes = unquote(tokens[++i]!).split(",").map(Number).filter(Number.isFinite)
    else if (t === "--fc" && tokens[i + 1]) filterCodes = unquote(tokens[++i]!).split(",").map(Number).filter(Number.isFinite)
    else if (t === "--fs" && tokens[i + 1]) filterSize = Number(unquote(tokens[++i]!))
    else if (t === "--follow-redirects") followRedirects = true
    else if (t === "--no-calibrate") calibrate = false
    else if (!t.startsWith("-") && !url) url = t
  }

  if (!url) return { error: "Missing target URL for /fuzz." }
  return { url, wordlist, method, headers, body, concurrency, timeoutMs, matchCodes, filterCodes, filterSize, followRedirects, calibrate }
}
