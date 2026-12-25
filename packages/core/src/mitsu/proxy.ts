import { spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import path from "node:path"
import type { Duplex } from "node:stream"
import { mergeScanResults } from "./findings-store.js"
import { resolveBinaryPath, resolveMitsuConfigDir } from "./platform.js"
import { createFindingId, maskSecret, type Finding } from "./scanner.js"
import { checkActiveTargetScope, isLocalhostTarget } from "./target-scope.js"

export const MAX_PROXY_EXCHANGES = 200
export const MAX_PROXY_BODY_BYTES = 64 * 1024

export interface ProxyExchange {
  readonly id: number
  readonly timestamp: string
  readonly method: string
  readonly url: string
  readonly host: string
  readonly status: number
  readonly responseSize: number
  readonly durationMs: number
  readonly requestHeaders: Record<string, string>
  readonly requestBody: string
  readonly responseHeaders: Record<string, string>
  readonly responseBody: string
  readonly tunnel?: boolean
  readonly passiveFindings: readonly string[]
}

export interface ProxyStatus {
  readonly running: boolean
  readonly host: string
  readonly port: number | null
  readonly mitm: boolean
  readonly caCertPath: string | null
  readonly exchangeCount: number
}

export interface ProxyReplayResult {
  readonly ok: boolean
  readonly blockedByScope?: boolean
  readonly statusBefore?: number
  readonly statusAfter?: number
  readonly sizeBefore?: number
  readonly sizeAfter?: number
  readonly changedHeaders?: readonly string[]
  readonly exchange?: ProxyExchange
  readonly message: string
}

const SECRET_RE =
  /(?:sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{30,}|Bearer\s+[A-Za-z0-9\-._~+/]+=*|api[_-]?key=[A-Za-z0-9\-_]{16,})/i
const STACK_TRACE_RE = /(?:at\s+\S+\s+\([^)]+:\d+:\d+\)|Traceback \(most recent call last\)|Fatal error:|SQLSTATE\[|NullReferenceException)/i
const DEBUG_HEADERS = ["x-powered-by", "x-debug-token", "x-aspnet-version", "server-timing"] as const

export function ensureProxyCa(configDir?: string): {
  readonly ok: boolean
  readonly certPath: string
  readonly keyPath: string
  readonly message: string
} {
  const caDir = path.join(resolveMitsuConfigDir(configDir), "proxy-ca")
  const certPath = path.join(caDir, "mitsucode-ca.crt")
  const keyPath = path.join(caDir, "mitsucode-ca.key")
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return { ok: true, certPath, keyPath, message: `Proxy CA ready: ${certPath}` }
  }
  const openssl = resolveBinaryPath("openssl")
  if (!openssl) {
    return {
      ok: false,
      certPath,
      keyPath,
      message: "openssl not found on PATH; HTTPS MITM CA generation requires openssl. Standard HTTP + HTTPS CONNECT works without it.",
    }
  }
  fs.mkdirSync(caDir, { recursive: true })
  const res = spawnSync(
    openssl,
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "365",
      "-subj",
      "/CN=MitsuCode Local Proxy CA/O=MitsuCode",
    ],
    { encoding: "utf8", timeout: 10_000, shell: false },
  )
  if (res.status !== 0 || !fs.existsSync(certPath)) {
    return { ok: false, certPath, keyPath, message: `Failed to generate CA cert: ${res.stderr || "openssl error"}` }
  }
  try {
    fs.chmodSync(keyPath, 0o600)
  } catch {
    // ignore on win32
  }
  return { ok: true, certPath, keyPath, message: `Generated local Proxy CA: ${certPath}` }
}

export function scanExchangePassively(
  exchange: Omit<ProxyExchange, "passiveFindings">,
  workspaceRoot?: string,
): readonly string[] {
  const notes: string[] = []
  const findings: Finding[] = []
  const now = new Date().toISOString()
  const fileLabel = `proxy:${exchange.host}`

  const addFinding = (ruleId: string, severity: Finding["severity"], title: string, snippet: string) => {
    notes.push(`[${severity}] ${title}`)
    findings.push({
      id: createFindingId(fileLabel, ruleId, `${exchange.url}|${snippet.slice(0, 80)}`),
      ruleId,
      category: "proxy-passive",
      severity,
      title,
      description: `Passive HTTP proxy detector flagged ${ruleId} on ${exchange.method} ${exchange.url}.`,
      recommendation: "Inspect the captured exchange via `/proxy show` and remediate the exposure or missing security header.",
      file: fileLabel,
      lineStart: exchange.id,
      lineEnd: exchange.id,
      snippet: maskSecret(snippet).slice(0, 200),
      source: "web",
      status: "OPEN",
      createdAt: now,
      updatedAt: now,
    })
  }

  // 1. Secret/token leak in URL or response body
  if (SECRET_RE.test(exchange.url)) {
    addFinding("PROXY_SECRET_IN_URL", "HIGH", "Secret or token exposed in URL query/path", exchange.url)
  }
  if (SECRET_RE.test(exchange.responseBody)) {
    const match = SECRET_RE.exec(exchange.responseBody)?.[0] ?? "secret"
    addFinding("PROXY_SECRET_IN_RESPONSE", "HIGH", "Potential secret/token leaked in HTTP response", match)
  }

  // 2. Permissive CORS (ACAO: * with ACAC: true)
  const acao = exchange.responseHeaders["access-control-allow-origin"]
  const acac = exchange.responseHeaders["access-control-allow-credentials"]
  if (acao === "*" && acac?.toLowerCase() === "true") {
    addFinding("PROXY_CORS_WILDCARD_CREDS", "HIGH", "Permissive CORS: ACAO '*' with Access-Control-Allow-Credentials: true", exchange.url)
  }

  // 3. Missing HttpOnly / Secure cookie flags
  const setCookie = exchange.responseHeaders["set-cookie"]
  if (setCookie) {
    const lower = setCookie.toLowerCase()
    if (!lower.includes("httponly") || !lower.includes("secure")) {
      addFinding(
        "PROXY_INSECURE_COOKIE",
        "MEDIUM",
        `Set-Cookie missing ${!lower.includes("httponly") ? "HttpOnly" : ""}${!lower.includes("httponly") && !lower.includes("secure") ? " & " : ""}${!lower.includes("secure") ? "Secure" : ""} flag`,
        setCookie.split(";")[0] ?? "Set-Cookie",
      )
    }
  }

  // 4. Stack traces & debug headers
  if (STACK_TRACE_RE.test(exchange.responseBody)) {
    addFinding("PROXY_STACK_TRACE", "MEDIUM", "Stack trace or internal error leaked in HTTP response", exchange.url)
  }
  for (const hdr of DEBUG_HEADERS) {
    if (exchange.responseHeaders[hdr]) {
      addFinding("PROXY_DEBUG_HEADER", "LOW", `Verbose/debug header exposed: ${hdr}: ${exchange.responseHeaders[hdr]}`, exchange.url)
    }
  }

  if (workspaceRoot && findings.length > 0) {
    try {
      mergeScanResults(workspaceRoot, [], findings, "web")
    } catch {
      // ignore persistence errors
    }
  }

  return notes
}

function normalizeHeaders(raw: http.IncomingHttpHeaders | Headers): Record<string, string> {
  const out: Record<string, string> = {}
  if (raw instanceof Headers) {
    raw.forEach((v, k) => {
      out[k.toLowerCase()] = v
    })
    return out
  }
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue
    out[k.toLowerCase()] = Array.isArray(v) ? v.join("; ") : String(v)
  }
  return out
}

function readBoundedStream(stream: http.IncomingMessage, maxBytes = MAX_PROXY_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let total = 0
    stream.on("data", (chunk: Buffer) => {
      if (total < maxBytes) {
        const remaining = maxBytes - total
        chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        total += Math.min(chunk.length, remaining)
      }
    })
    stream.on("end", () => resolve(Buffer.concat(chunks)))
    stream.on("error", () => resolve(Buffer.concat(chunks)))
  })
}

export class LocalProxyManager {
  private server: http.Server | null = null
  private readonly sockets = new Set<net.Socket | Duplex>()
  private port: number | null = null
  private mitm = false
  private caCertPath: string | null = null
  private workspaceRoot: string = process.cwd()
  private exchanges: ProxyExchange[] = []
  private nextId = 1

  getStatus(): ProxyStatus {
    return {
      running: this.server !== null,
      host: "127.0.0.1",
      port: this.port,
      mitm: this.mitm,
      caCertPath: this.caCertPath,
      exchangeCount: this.exchanges.length,
    }
  }

  private pushExchange(raw: Omit<ProxyExchange, "id" | "passiveFindings">): ProxyExchange {
    const id = this.nextId++
    const base = { ...raw, id }
    const passiveFindings = scanExchangePassively(base, this.workspaceRoot)
    const entry: ProxyExchange = { ...base, passiveFindings }
    this.exchanges.push(entry)
    if (this.exchanges.length > MAX_PROXY_EXCHANGES) {
      this.exchanges = this.exchanges.slice(this.exchanges.length - MAX_PROXY_EXCHANGES)
    }
    return entry
  }

  async start(options?: {
    readonly port?: number
    readonly mitm?: boolean
    readonly workspaceRoot?: string
    readonly configDir?: string
  }): Promise<{ readonly ok: boolean; readonly port?: number; readonly message: string }> {
    await this.stop()
    this.workspaceRoot = path.resolve(options?.workspaceRoot ?? process.cwd())
    const targetPort = options?.port ?? 8080
    this.mitm = Boolean(options?.mitm)

    if (this.mitm) {
      const ca = ensureProxyCa(options?.configDir)
      this.caCertPath = ca.ok ? ca.certPath : null
    } else {
      this.caCertPath = null
    }

    const server = http.createServer(async (req, res) => {
      const started = Date.now()
      const method = req.method ?? "GET"
      const rawUrl = req.url ?? "/"
      const hostHeader = req.headers.host ?? "127.0.0.1"
      const fullUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `http://${hostHeader}${rawUrl}`
      let parsed: URL
      try {
        parsed = new URL(fullUrl)
      } catch {
        res.writeHead(400, { "content-type": "text/plain" })
        res.end("Bad proxy request URL")
        return
      }

      const reqBodyBuf = await readBoundedStream(req, MAX_PROXY_BODY_BYTES)
      const reqHeaders = normalizeHeaders(req.headers)
      const fwdHeaders: Record<string, string> = {}
      for (const [k, v] of Object.entries(reqHeaders)) {
        if (k === "proxy-connection" || k === "connection" || k === "host") continue
        fwdHeaders[k] = v
      }

      try {
        const upstream = await fetch(parsed.toString(), {
          method,
          headers: fwdHeaders,
          body: method !== "GET" && method !== "HEAD" && reqBodyBuf.length > 0 ? new Uint8Array(reqBodyBuf) : undefined,
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        })
        const respBuf = Buffer.from(await upstream.arrayBuffer())
        const respHeaders = normalizeHeaders(upstream.headers)
        const outHeaders: Record<string, string> = {}
        for (const [k, v] of Object.entries(respHeaders)) {
          if (k === "transfer-encoding" || k === "content-encoding" || k === "content-length") continue
          outHeaders[k] = v
        }
        outHeaders["content-length"] = String(respBuf.length)

        res.writeHead(upstream.status, outHeaders)
        res.end(respBuf)

        this.pushExchange({
          timestamp: new Date().toISOString(),
          method,
          url: parsed.toString(),
          host: parsed.hostname,
          status: upstream.status,
          responseSize: respBuf.length,
          durationMs: Date.now() - started,
          requestHeaders: reqHeaders,
          requestBody: reqBodyBuf.toString("utf8"),
          responseHeaders: respHeaders,
          responseBody: respBuf.subarray(0, MAX_PROXY_BODY_BYTES).toString("utf8"),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        res.writeHead(502, { "content-type": "text/plain" })
        res.end(`Proxy upstream error: ${msg}`)
        this.pushExchange({
          timestamp: new Date().toISOString(),
          method,
          url: parsed.toString(),
          host: parsed.hostname,
          status: 502,
          responseSize: msg.length,
          durationMs: Date.now() - started,
          requestHeaders: reqHeaders,
          requestBody: reqBodyBuf.toString("utf8"),
          responseHeaders: {},
          responseBody: msg,
        })
      }
    })

    server.on("connection", (socket) => {
      this.sockets.add(socket)
      socket.on("close", () => this.sockets.delete(socket))
    })

    // HTTPS CONNECT tunneling
    server.on("connect", (req, clientSocket, head) => {
      const started = Date.now()
      this.sockets.add(clientSocket)
      clientSocket.on("close", () => this.sockets.delete(clientSocket))

      const [targetHost, targetPortRaw] = (req.url ?? "").split(":")
      const targetPort = Number(targetPortRaw) || 443
      if (!targetHost) {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n")
        return
      }

      const upstreamSocket = net.connect(targetPort, targetHost, () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
        if (head.length > 0) upstreamSocket.write(head)
        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        this.pushExchange({
          timestamp: new Date().toISOString(),
          method: "CONNECT",
          url: `https://${targetHost}:${targetPort}`,
          host: targetHost,
          status: 200,
          responseSize: 0,
          durationMs: Date.now() - started,
          requestHeaders: normalizeHeaders(req.headers),
          requestBody: "",
          responseHeaders: {},
          responseBody: "",
          tunnel: true,
        })
      })
      this.sockets.add(upstreamSocket)
      upstreamSocket.on("close", () => this.sockets.delete(upstreamSocket))
      upstreamSocket.on("error", () => {
        try {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
        } catch {
          // ignore
        }
      })
    })

    return new Promise((resolve) => {
      server.once("error", (err: NodeJS.ErrnoException) => {
        const msg =
          err.code === "EADDRINUSE"
            ? `Port ${targetPort} is already in use. Choose another port: /proxy start ${targetPort + 1}`
            : `Failed to start proxy: ${err.message}`
        resolve({ ok: false, message: msg })
      })
      server.listen(targetPort, "127.0.0.1", () => {
        const addr = server.address()
        const boundPort = typeof addr === "object" && addr ? addr.port : targetPort
        this.server = server
        this.port = boundPort
        resolve({
          ok: true,
          port: boundPort,
          message: `HTTP/HTTPS proxy listening on http://127.0.0.1:${boundPort}${this.mitm ? ` (MITM CA: ${this.caCertPath ?? "unavailable"})` : ""}.`,
        })
      })
    })
  }

  list(filter?: string): readonly ProxyExchange[] {
    if (!filter?.trim()) return [...this.exchanges]
    const f = filter.trim().toLowerCase()
    return this.exchanges.filter(
      (e) =>
        e.url.toLowerCase().includes(f) ||
        e.method.toLowerCase() === f ||
        String(e.status) === f ||
        e.host.toLowerCase().includes(f),
    )
  }

  get(id: number): ProxyExchange | undefined {
    return this.exchanges.find((e) => e.id === id)
  }

  clear(): void {
    this.exchanges = []
  }

  async replay(
    id: number,
    options?: {
      readonly method?: string
      readonly headers?: Record<string, string>
      readonly body?: string
      readonly workspaceRoot?: string
    },
  ): Promise<ProxyReplayResult> {
    const orig = this.get(id)
    if (!orig) return { ok: false, message: `Exchange #${id} not found.` }
    if (orig.tunnel) return { ok: false, message: `Exchange #${id} is a raw CONNECT tunnel and cannot be replayed as HTTP.` }

    const root = path.resolve(options?.workspaceRoot ?? this.workspaceRoot)
    if (!isLocalhostTarget(orig.host)) {
      const scope = checkActiveTargetScope(root, orig.url)
      if (!scope.allowed) {
        return {
          ok: false,
          blockedByScope: true,
          message: `GUARD/Scope blocked replay to ${orig.host}: ${scope.reason}. Run \`/scope add ${orig.host}\` to authorize.`,
        }
      }
    }

    const method = (options?.method ?? orig.method).toUpperCase()
    const mergedHeaders: Record<string, string> = { ...orig.requestHeaders }
    delete mergedHeaders["host"]
    delete mergedHeaders["content-length"]
    delete mergedHeaders["proxy-connection"]
    delete mergedHeaders["connection"]
    if (options?.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        mergedHeaders[k.toLowerCase()] = v
      }
    }
    const body = options?.body !== undefined ? options.body : orig.requestBody
    const started = Date.now()

    try {
      const res = await fetch(orig.url, {
        method,
        headers: mergedHeaders,
        body: method !== "GET" && method !== "HEAD" && body.length > 0 ? body : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      })
      const respBuf = Buffer.from(await res.arrayBuffer())
      const respHeaders = normalizeHeaders(res.headers)
      const replayed = this.pushExchange({
        timestamp: new Date().toISOString(),
        method,
        url: orig.url,
        host: orig.host,
        status: res.status,
        responseSize: respBuf.length,
        durationMs: Date.now() - started,
        requestHeaders: mergedHeaders,
        requestBody: body,
        responseHeaders: respHeaders,
        responseBody: respBuf.subarray(0, MAX_PROXY_BODY_BYTES).toString("utf8"),
      })

      const changedHeaders: string[] = []
      const allKeys = new Set([...Object.keys(orig.responseHeaders), ...Object.keys(respHeaders)])
      for (const key of allKeys) {
        if (orig.responseHeaders[key] !== respHeaders[key]) {
          changedHeaders.push(`${key}: ${orig.responseHeaders[key] ?? "(none)"} -> ${respHeaders[key] ?? "(none)"}`)
        }
      }
      const delta = respBuf.length - orig.responseSize
      const deltaStr = delta >= 0 ? `+${delta}` : String(delta)
      return {
        ok: true,
        statusBefore: orig.status,
        statusAfter: res.status,
        sizeBefore: orig.responseSize,
        sizeAfter: respBuf.length,
        changedHeaders,
        exchange: replayed,
        message: [
          `Replayed #${id} as #${replayed.id} (${method} ${orig.url}):`,
          `  Status : ${orig.status} -> ${res.status}`,
          `  Size   : ${orig.responseSize}B -> ${respBuf.length}B (${deltaStr}B)`,
          ...(changedHeaders.length > 0 ? [`  Headers: ${changedHeaders.slice(0, 6).join(" | ")}`] : []),
        ].join("\n"),
      }
    } catch (err) {
      return { ok: false, message: `Replay failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  buildSubagentSnapshot(id: number, target: "sec-audit" | "exploit-dev"): { readonly ok: boolean; readonly prompt?: string; readonly message: string } {
    const ex = this.get(id)
    if (!ex) return { ok: false, message: `Exchange #${id} not found.` }
    const hasAuth = Boolean(ex.requestHeaders["authorization"] || ex.requestHeaders["cookie"])
    const maskedReqHeaders = Object.entries(ex.requestHeaders)
      .map(([k, v]) => `${k}: ${k === "authorization" || k === "cookie" ? maskSecret(v) : v}`)
      .join("\n")
    const prompt = [
      `@${target} Analyze captured HTTP exchange #${ex.id} from /proxy:`,
      ...(hasAuth ? ["[NOTE: Authorization/Cookie headers were masked before model handoff.]"] : []),
      `${ex.method} ${ex.url} -> HTTP ${ex.status} (${ex.responseSize}B, ${ex.durationMs}ms)`,
      "",
      "Request Headers:",
      maskedReqHeaders || "(none)",
      ...(ex.requestBody ? ["", "Request Body (truncated):", ex.requestBody.slice(0, 1200)] : []),
      "",
      "Response Headers:",
      Object.entries(ex.responseHeaders)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n") || "(none)",
      ...(ex.responseBody ? ["", "Response Body (truncated):", ex.responseBody.slice(0, 1500)] : []),
      ...(ex.passiveFindings.length > 0 ? ["", "Passive 0-token findings:", ...ex.passiveFindings.map((f) => `- ${f}`)] : []),
    ].join("\n")
    return { ok: true, prompt, message: `Prepared exchange #${id} for @${target}.` }
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      try {
        socket.destroy()
      } catch {
        // ignore
      }
    }
    this.sockets.clear()
    if (this.server) {
      const srv = this.server
      this.server = null
      this.port = null
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
  }
}

let singleton: LocalProxyManager | null = null
let exitRegistered = false

export function getProxyManager(): LocalProxyManager {
  if (!singleton) {
    singleton = new LocalProxyManager()
    if (!exitRegistered) {
      exitRegistered = true
      process.once("exit", () => {
        void singleton?.stop()
      })
    }
  }
  return singleton
}

export function formatProxyList(exchanges: readonly ProxyExchange[]): string {
  if (exchanges.length === 0) return "Proxy traffic log is empty."
  const lines = [`Proxy Traffic (${exchanges.length} captured):`]
  for (const e of exchanges.slice(-25)) {
    const warn = e.passiveFindings.length > 0 ? ` [!${e.passiveFindings.length}]` : ""
    lines.push(`  #${String(e.id).padEnd(3)} ${e.method.padEnd(7)} ${String(e.status).padEnd(4)} ${String(e.responseSize).padStart(7)}B ${String(e.durationMs).padStart(4)}ms  ${e.url}${warn}`)
  }
  return lines.join("\n")
}
