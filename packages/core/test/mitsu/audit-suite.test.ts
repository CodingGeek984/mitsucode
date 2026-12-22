import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { inspectJwt, runAuditWeb } from "../../src/mitsu/audit-web.js"
import { loadFindings } from "../../src/mitsu/findings-store.js"
import { parseDnsTxtEmailAuth, runPassiveOsint } from "../../src/mitsu/osint.js"
import { exportAuditReportMd } from "../../src/mitsu/report.js"
import {
  addTargetToScope,
  checkActiveTargetScope,
  clearTargetScope,
  formatTargetScopeList,
  removeTargetFromScope,
} from "../../src/mitsu/target-scope.js"
import { detectDiagnosticTools, formatToolsStatus, runDiagnosticTool } from "../../src/mitsu/tools-bridge.js"

const tempDirs: string[] = []

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-audit-suite-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("Block 2: Target Scope + GUARD", () => {
  test("allows localhost by default, blocks external targets with /scope add hint, and matches domain/CIDR/IP/URL", () => {
    const dir = makeTempWorkspace()

    expect(checkActiveTargetScope(dir, "http://localhost:3000").allowed).toBe(true)
    expect(checkActiveTargetScope(dir, "http://127.0.0.1:8080").allowed).toBe(true)

    const blocked = checkActiveTargetScope(dir, "https://example.com")
    expect(blocked.allowed).toBe(false)
    expect(blocked.reason).toContain("/scope add example.com")

    expect(addTargetToScope(dir, "example.com").ok).toBe(true)
    expect(addTargetToScope(dir, "10.20.30.0/24").ok).toBe(true)
    expect(addTargetToScope(dir, "192.168.50.5").ok).toBe(true)
    expect(checkActiveTargetScope(dir, "https://api.example.com/v1").allowed).toBe(true)
    expect(checkActiveTargetScope(dir, "10.20.30.42").allowed).toBe(true)
    expect(checkActiveTargetScope(dir, "10.20.31.1").allowed).toBe(false)
    expect(checkActiveTargetScope(dir, "192.168.50.5").allowed).toBe(true)
    expect(formatTargetScopeList(dir)).toContain("example.com")

    expect(removeTargetFromScope(dir, "example.com").ok).toBe(true)
    expect(checkActiveTargetScope(dir, "https://example.com").allowed).toBe(false)

    clearTargetScope(dir)
    expect(checkActiveTargetScope(dir, "10.20.30.42").allowed).toBe(false)
  })
})

describe("Block 2: Passive /osint (DNS, TLS, RDAP, CT, HTTP, @username)", () => {
  test("parses SPF/DMARC/DKIM TXT records", () => {
    const parsed = parseDnsTxtEmailAuth([
      "v=spf1 include:_spf.example.com -all",
      "v=DMARC1; p=reject; rua=mailto:dmarc@example.com",
    ])
    expect(parsed.hasSpf).toBe(true)
    expect(parsed.spfStrict).toBe(true)
    expect(parsed.hasDmarc).toBe(true)
    expect(parsed.dmarcPolicy).toBe("reject")
  })

  test("runs passive domain inventory and stores [ASSET] findings", async () => {
    const dir = makeTempWorkspace()
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("rdap.org/domain")) {
        return new Response(JSON.stringify({ handle: "EX-1", status: ["active"], entities: [] }), { status: 200 })
      }
      if (url.includes("crt.sh")) {
        return new Response(JSON.stringify([{ name_value: "api.demo.test\nwww.demo.test" }]), { status: 200 })
      }
      if (url === "https://demo.test") {
        return new Response(`<html><script src="/app.js"></script></html>`, {
          status: 200,
          headers: { server: "nginx/1.24", "x-powered-by": "Express" },
        })
      }
      if (url === "https://demo.test/app.js") {
        return new Response(`const ep = "/api/v1/users"; const k = "AKIA1234567890ABCDEF";`, { status: 200 })
      }
      return new Response("", { status: 404 })
    }) as typeof fetch

    const report = await runPassiveOsint(dir, "demo.test", {
      fetchImpl: fakeFetch,
      dnsImpl: {
        resolve4: async () => ["93.184.216.34"],
        resolve6: async () => [],
        resolveMx: async () => [{ priority: 10, exchange: "mail.demo.test" }],
        resolveNs: async () => ["ns1.demo.test"],
        resolveTxt: async () => [],
        resolveCname: async () => [],
        resolveCaa: async () => [],
        reverse: async () => ["demo.test"],
      },
      tlsInspectImpl: async () => ({
        ok: true,
        issuer: "Test CA",
        validTo: "2026-01-01T00:00:00Z",
        daysRemaining: 5,
        protocol: "TLSv1.1",
        sans: ["demo.test", "www.demo.test"],
      }),
    })

    expect(report.ok).toBe(true)
    expect(report.subdomains).toContain("api.demo.test")
    expect(report.http?.discoveredEndpoints).toContain("/api/v1/users")
    const ruleIds = report.findings.map((f) => f.ruleId)
    expect(ruleIds).toContain("ASSET_MISSING_SPF")
    expect(ruleIds).toContain("ASSET_MISSING_DMARC")
    expect(ruleIds).toContain("ASSET_TLS_EXPIRING_SOON")
    expect(ruleIds).toContain("ASSET_TLS_DEPRECATED_PROTOCOL")
    expect(ruleIds).toContain("ASSET_JS_EXPOSED_SECRET")
    expect(loadFindings(dir).some((f) => f.source === "asset")).toBe(true)
  })

  test("checks @username public profiles", async () => {
    const dir = makeTempWorkspace()
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("github.com/octocat")) return new Response("ok", { status: 200 })
      if (url.includes("hacker-news")) return new Response("null", { status: 200 })
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const report = await runPassiveOsint(dir, "@octocat", { fetchImpl: fakeFetch })
    expect(report.ok).toBe(true)
    expect(report.kind).toBe("username")
    expect(report.profiles?.find((p) => p.platform === "GitHub")?.exists).toBe(true)
    expect(report.profiles?.find((p) => p.platform === "HackerNews")?.exists).toBe(false)
  })
})

describe("Block 2: JWT Inspector & /audit-web against local mock HTTP server", () => {
  test("detects alg=none, missing exp, and sensitive payload fields in JWT", () => {
    const dir = makeTempWorkspace()
    const b64 = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url")
    const badJwt = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "u1", password: "secret" })}.`
    const res = inspectJwt(badJwt, dir)
    expect(res.ok).toBe(true)
    expect(res.issues.map((i) => i.ruleId)).toEqual(
      expect.arrayContaining(["JWT_ALG_NONE", "JWT_MISSING_EXP", "JWT_SENSITIVE_PAYLOAD_FIELDS"]),
    )

    const goodJwt = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
      sub: "u1",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.sig`
    const okRes = inspectJwt(goodJwt)
    expect(okRes.ok).toBe(true)
    expect(okRes.issues.length).toBe(0)
  })

  test("runs /audit-web against a live local mock server and attaches curl repro commands", async () => {
    const dir = makeTempWorkspace()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url)
        if (req.method === "OPTIONS") {
          return new Response(null, { status: 204, headers: { Allow: "GET, POST, OPTIONS, TRACE, DELETE" } })
        }
        if (req.method === "TRACE") {
          return new Response("TRACE echo", { status: 200 })
        }
        if (url.pathname === "/.env") {
          return new Response("API_KEY=demo_value\n", { status: 200, headers: { "Content-Type": "text/plain" } })
        }
        if (url.pathname === "/graphql" && req.method === "POST") {
          return new Response(JSON.stringify({ data: { __schema: { queryType: { name: "Query" } } } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        }
        if (url.searchParams.get("next")) {
          return new Response(null, { status: 302, headers: { Location: url.searchParams.get("next")! } })
        }
        const origin = req.headers.get("origin") ?? "*"
        return new Response("ok", {
          status: 200,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Set-Cookie": "sid=abc123; Path=/",
          },
        })
      },
    })

    try {
      const report = await runAuditWeb(dir, `http://127.0.0.1:${server.port}/`)
      expect(report.ok).toBe(true)
      expect(report.blocked).toBe(false)
      const rules = report.findings.map((f) => f.ruleId)
      expect(rules).toContain("WEB_CORS_ORIGIN_REFLECTION")
      expect(rules).toContain("WEB_INSECURE_COOKIE_FLAGS")
      expect(rules).toContain("WEB_TRACE_ENABLED")
      expect(rules).toContain("WEB_EXPOSED_ENV")
      expect(rules).toContain("WEB_GRAPHQL_INTROSPECTION")
      expect(rules).toContain("WEB_OPEN_REDIRECT")
      for (const finding of report.findings) {
        expect(finding.reproCommand).toContain("curl ")
      }

      // Generate unified SECURITY_AUDIT.md
      const exported = exportAuditReportMd(dir)
      const md = fs.readFileSync(exported.filePath, "utf8")
      expect(md).toContain("[PENTEST]")
      expect(md).toContain("[OSINT]")
      expect(md).toContain("[TOOL]")
      expect(md).toContain("Risk Score")
      expect(md).toContain("Manual Verification")
      expect(md).toContain("Prioritized Remediation Plan")
    } finally {
      server.stop(true)
    }
  })
})

describe("Block 2: System Diagnostic Tools Bridge (/tools)", () => {
  test("detects tools and gates active runs on /scope + GUARD", () => {
    const dir = makeTempWorkspace()
    const detected = detectDiagnosticTools((bin) => (bin === "curl" || bin === "nmap" ? `/usr/bin/${bin}` : undefined))
    const status = formatToolsStatus(detected)
    expect(status.title).toContain("2/10")
    expect(status.message).toContain("curl✓")
    expect(status.message).toContain("nmap✓")

    // External target not in scope -> blocked
    const outOfScope = runDiagnosticTool(dir, "nmap", ["-sV", "example.com"], "example.com", {
      guardApproved: true,
    })
    expect(outOfScope.blocked).toBe(true)
    expect(outOfScope.message).toContain("/scope add")

    // In scope but GUARD not approved -> blocked
    addTargetToScope(dir, "example.com")
    const needsGuard = runDiagnosticTool(dir, "nmap", ["-sV", "example.com"], "example.com", {
      guardApproved: false,
    })
    expect(needsGuard.blocked).toBe(true)
    expect(needsGuard.message).toContain("GUARD")

    // In scope + GUARD approved -> runs via mock exec
    const okRun = runDiagnosticTool(dir, "nmap", ["-sV", "example.com"], "example.com", {
      guardApproved: true,
      execImpl: () => ({ status: 0, stdout: "80/tcp open http nginx", stderr: "" }),
    })
    expect(okRun.ok).toBe(true)
    expect(okRun.findings.length).toBe(1)
    expect(okRun.findings[0]?.source).toBe("tool")
  })
})
