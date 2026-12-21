import { describe, expect, test } from "bun:test"
import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import {
  collectProjectDependencies,
  parseBunLockDeps,
  parseGoModDeps,
  parsePackageJsonDeps,
  parsePackageLockDeps,
  parsePyprojectTomlDeps,
  parseRequirementsTxtDeps,
  runDepsAndDockerAudit,
  scanDockerComposeContent,
  scanDockerfileContent,
} from "../../src/mitsu/deps-docker.js"
import { runLocalProbe, validateLocalProbeTarget } from "../../src/mitsu/probe.js"
import { computeShannonEntropy, scanContent } from "../../src/mitsu/scanner.js"
import { installPreCommitHook, MITSU_HOOK_MARKER, runStagedOrWorkspaceScan } from "../../src/mitsu/precommit-hook.js"
import { loadFindings, mergeScanResults } from "../../src/mitsu/findings-store.js"
import { exportAuditReportMd, SECURITY_AUDIT_MD_FILENAME } from "../../src/mitsu/report.js"

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe("Block 2: /deps manifest parsers, OSV.dev batch + cache + offline fallback, and Docker rules", () => {
  test("parses package.json, package-lock.json, bun.lock, requirements.txt, pyproject.toml, and go.mod", () => {
    const pkgDeps = parsePackageJsonDeps(
      "package.json",
      JSON.stringify({ dependencies: { lodash: "^4.17.20", local: "workspace:*" }, devDependencies: { vite: "~5.0.0" } }),
    )
    expect(pkgDeps.map((d) => `${d.ecosystem}:${d.name}@${d.version}`)).toEqual([
      "npm:lodash@4.17.20",
      "npm:vite@5.0.0",
    ])

    const lockDeps = parsePackageLockDeps(
      "package-lock.json",
      JSON.stringify({ packages: { "": {}, "node_modules/minimist": { version: "1.2.5" } } }),
    )
    expect(lockDeps.map((d) => `${d.name}@${d.version}`)).toEqual(["minimist@1.2.5"])

    const bunDeps = parseBunLockDeps(
      "bun.lock",
      `{\n  "packages": {\n    "axios": ["axios@1.6.0", "", {}],\n    "@scope/pkg": ["@scope/pkg@2.1.3", "", {}]\n  }\n}\n`,
    )
    expect(bunDeps.map((d) => `${d.name}@${d.version}`)).toEqual(["axios@1.6.0", "@scope/pkg@2.1.3"])

    const reqDeps = parseRequirementsTxtDeps("requirements.txt", "flask==2.2.0\nurllib3[secure]>=1.26.5 # comment\n-r base.txt\n")
    expect(reqDeps.map((d) => `${d.ecosystem}:${d.name}@${d.version}`)).toEqual([
      "PyPI:flask@2.2.0",
      "PyPI:urllib3@1.26.5",
    ])

    const pyprojDeps = parsePyprojectTomlDeps(
      "pyproject.toml",
      `[project]\ndependencies = ["fastapi==0.109.0"]\n[tool.poetry.dependencies]\npython = "^3.11"\nrequests = "^2.31.0"\n`,
    )
    expect(pyprojDeps.map((d) => `${d.name}@${d.version}`)).toEqual(["fastapi@0.109.0", "requests@2.31.0"])

    const goDeps = parseGoModDeps(
      "go.mod",
      `module example.com/demo\n\nrequire (\n\tgithub.com/gin-gonic/gin v1.9.1\n\tgolang.org/x/net v0.17.0 // indirect\n)\n`,
    )
    expect(goDeps.map((d) => `${d.ecosystem}:${d.name}@${d.version}`)).toEqual([
      "Go:github.com/gin-gonic/gin@v1.9.1",
      "Go:golang.org/x/net@v0.17.0",
    ])
  })

  test("queries OSV.dev in a single batch, caches for 1 hour, handles offline fallback, and merges [DEPS]+[DOCKER] into findings store", async () => {
    const dir = makeTempDir("mitsu-deps-")
    try {
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: "app", dependencies: { lodash: "4.17.20" } }),
        "utf8",
      )
      fs.writeFileSync(
        path.join(dir, "Dockerfile"),
        `FROM node:latest\nENV DB_PASSWORD=SuperSecretPass99!\nCMD ["node", "index.js"]\n`,
        "utf8",
      )
      fs.writeFileSync(
        path.join(dir, "docker-compose.yml"),
        [
          "services:",
          "  web:",
          "    image: myapp:latest",
          "    privileged: true",
          "    network_mode: host",
          "  db:",
          "    image: postgres:16",
          "    ports:",
          '      - "0.0.0.0:5432:5432"',
          '      - "6379:6379"',
          '      - "127.0.0.1:27017:27017"',
        ].join("\n"),
        "utf8",
      )

      const collected = collectProjectDependencies(dir)
      expect(collected.dependencies).toHaveLength(1)

      let fetchCalls = 0
      const mockFetch = (async () => {
        fetchCalls++
        return new Response(
          JSON.stringify({
            results: [
              {
                vulns: [
                  {
                    id: "GHSA-35jh-r3h4-6jhm",
                    aliases: ["CVE-2021-23337"],
                    summary: "Command injection in lodash template",
                    database_specific: { severity: "HIGH" },
                    affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: "4.17.21" }] }] }],
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )
      }) as unknown as typeof fetch

      // 1. Live batch call
      const first = await runDepsAndDockerAudit(dir, { fetchImpl: mockFetch, now: 1_700_000_000_000 })
      expect(fetchCalls).toBe(1)
      expect(first.osvOffline).toBe(false)
      expect(first.osvCached).toBe(false)
      expect(first.depFindings).toHaveLength(1)
      expect(first.depFindings[0]!.source).toBe("deps")
      expect(first.depFindings[0]!.title).toContain("CVE-2021-23337")
      expect(first.depFindings[0]!.recommendation).toContain("4.17.21")

      // Docker rules: root user, ENV secret, :latest (x2), privileged, host net, 5432 + 6379 (NOT 127.0.0.1:27017)
      const dockerRuleIds = first.dockerFindings.map((f) => f.ruleId)
      expect(dockerRuleIds).toContain("DOCKER_ROOT_USER")
      expect(dockerRuleIds).toContain("DOCKER_SECRET_IN_ENV_ARG")
      expect(dockerRuleIds).toContain("DOCKER_LATEST_TAG")
      expect(dockerRuleIds).toContain("DOCKER_PRIVILEGED")
      expect(dockerRuleIds).toContain("DOCKER_HOST_NETWORK")
      expect(dockerRuleIds).toContain("DOCKER_DB_PORT_PUBLIC")
      expect(first.dockerFindings.some((f) => f.snippet.includes("27017"))).toBe(false)

      // Findings persisted in unified store
      const stored = loadFindings(dir)
      expect(stored.some((f) => f.source === "deps")).toBe(true)
      expect(stored.some((f) => f.source === "docker")).toBe(true)

      // 2. Cached call within 1h -> 0 extra network requests
      const second = await runDepsAndDockerAudit(dir, { fetchImpl: mockFetch, now: 1_700_000_500_000 })
      expect(fetchCalls).toBe(1)
      expect(second.osvCached).toBe(true)
      expect(second.depFindings).toHaveLength(1)

      // 3. Offline fallback (after cache bypass / expiry) -> does not crash, still reports Docker findings
      const failingFetch = (async () => {
        throw new Error("ENETUNREACH")
      }) as unknown as typeof fetch
      const offline = await runDepsAndDockerAudit(dir, { fetchImpl: failingFetch, bypassCache: true })
      expect(offline.osvOffline).toBe(true)
      expect(offline.message).toContain("offline fallback")
      expect(offline.dockerFindings.length).toBeGreaterThan(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("clean hardened Dockerfile & compose produce 0 Docker findings", () => {
    const cleanDockerfile = `FROM node:22-alpine\nWORKDIR /app\nUSER node\nCMD ["node", "server.js"]\n`
    const cleanCompose = `services:\n  db:\n    image: postgres:16.4\n    ports:\n      - "127.0.0.1:5432:5432"\n    environment:\n      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}\n`
    expect(scanDockerfileContent("Dockerfile", cleanDockerfile)).toHaveLength(0)
    expect(scanDockerComposeContent("docker-compose.yml", cleanCompose)).toHaveLength(0)
  })
})

describe("Block 2: Localhost-only DAST /probe", () => {
  test("blocks external domains, LAN/metadata IPs, and non-HTTP schemes", () => {
    expect(validateLocalProbeTarget("https://example.com").ok).toBe(false)
    expect(validateLocalProbeTarget("http://169.254.169.254/latest/meta-data").ok).toBe(false)
    expect(validateLocalProbeTarget("http://192.168.1.10:8080").ok).toBe(false)
    expect(validateLocalProbeTarget("file:///etc/passwd").ok).toBe(false)
    expect(validateLocalProbeTarget("http://localhost:3000").ok).toBe(true)
    expect(validateLocalProbeTarget("http://127.0.0.1:8080").ok).toBe(true)
    expect(validateLocalProbeTarget("http://[::1]:5173").ok).toBe(true)
  })

  test("probes a live local HTTP server for headers, CORS, cookies, banners, tracebacks, and exposed paths", async () => {
    const dir = makeTempDir("mitsu-probe-")
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/.env") {
          return new Response("DB_PASSWORD=topsecret\n", { status: 200, headers: { "Content-Type": "text/plain" } })
        }
        if (url.pathname === "/.git/HEAD") {
          return new Response("ref: refs/heads/main\n", { status: 200, headers: { "Content-Type": "text/plain" } })
        }
        if (url.pathname === "/openapi.json") {
          return new Response('{"openapi":"3.1.0","paths":{}}', {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        }
        if (url.pathname === "/__mitsucode_probe_404_check__") {
          return new Response("Traceback (most recent call last):\n  File \"app.py\", line 12\n", { status: 500 })
        }
        const origin = req.headers.get("origin") ?? "*"
        return new Response("ok", {
          status: 200,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            "Set-Cookie": "sid=abc123; Path=/",
            Server: "Express/4.18.2",
            "X-Powered-By": "Express",
          },
        })
      },
    })

    try {
      // External host refused by runLocalProbe
      const blocked = await runLocalProbe(dir, "https://google.com")
      expect(blocked.ok).toBe(false)
      expect(blocked.blocked).toBe(true)
      expect(blocked.message).toContain("GUARD BLOCKED")

      // Local test server scanned successfully
      const report = await runLocalProbe(dir, `http://127.0.0.1:${server.port}`)
      expect(report.ok).toBe(true)
      expect(report.blocked).toBe(false)

      const rules = report.findings.map((f) => f.ruleId)
      expect(rules).toContain("PROBE_MISSING_CSP")
      expect(rules).toContain("PROBE_MISSING_XCTO")
      expect(rules).toContain("PROBE_MISSING_XFO")
      expect(rules).toContain("PROBE_MISSING_REFERRER")
      expect(rules).toContain("PROBE_CORS_ORIGIN_REFLECTION")
      expect(rules).toContain("PROBE_INSECURE_COOKIE")
      expect(rules).toContain("PROBE_SERVER_BANNER")
      expect(rules).toContain("PROBE_DEBUG_TRACEBACK")
      expect(rules).toContain("PROBE_EXPOSED_ENV")
      expect(rules).toContain("PROBE_EXPOSED_GIT_HEAD")
      expect(rules).toContain("PROBE_EXPOSED_OPENAPI_JSON")

      // Stored in unified findings store with source "probe"
      expect(loadFindings(dir).some((f) => f.source === "probe")).toBe(true)
    } finally {
      server.stop(true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("Block 2: Enhanced /scan SAST + Shannon entropy, pre-commit hook, and /audit-report SECURITY_AUDIT.md", () => {
  test("detects high-entropy secrets while ignoring UUIDs, SHA hashes, and placeholders, plus SSRF, deserialization, path traversal, NoSQLi", () => {
    expect(computeShannonEntropy("aaaaaaaaaaaa")).toBe(0)
    expect(computeShannonEntropy("xK9#mP2$vL8@qR5!zW3&nT7*bY4")).toBeGreaterThan(4.2)

    const customSecret = ["Z9k", "4Lm", "8Qp", "2Vx", "7Nr", "5Ty", "1Wc", "6Hj", "0Df"].join("")
    const code = [
      `const custom_api_token = "${customSecret}"`,
      `const request_token = "550e8400-e29b-41d4-a716-446655440000"`, // UUID -> ignored
      `const checksum_key = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"`, // SHA256 -> ignored
      `const api_token = "changeme-example-placeholder-token"`, // placeholder -> ignored
      `const resp = await fetch(req.query.targetUrl)`,
      `const obj = pickle.loads(rawBytes)`,
      `const cfg = yaml.load(userYaml)`,
      `const safeCfg = yaml.safe_load(userYaml)`,
      `const fileHandle = open(request.args["file"])`,
      `const users = await db.users.find(req.body)`,
      `const cipher = crypto.createCipher("aes-256-cbc", secret)`,
    ].join("\n")

    const findings = scanContent("src/vuln.ts", code)
    const ruleIds = findings.map((f) => f.ruleId)

    expect(ruleIds).toContain("SECRET_HIGH_ENTROPY")
    expect(findings.filter((f) => f.ruleId === "SECRET_HIGH_ENTROPY")).toHaveLength(1) // UUID/SHA/placeholder filtered out
    expect(findings.find((f) => f.ruleId === "SECRET_HIGH_ENTROPY")!.snippet).not.toContain(customSecret)
    expect(ruleIds).toContain("SSRF_UNVALIDATED_URL")
    expect(ruleIds).toContain("UNSAFE_DESERIALIZATION")
    expect(findings.filter((f) => f.ruleId === "UNSAFE_DESERIALIZATION")).toHaveLength(2) // pickle.loads + yaml.load (NOT yaml.safe_load)
    expect(ruleIds).toContain("PATH_TRAVERSAL_USER_INPUT")
    expect(ruleIds).toContain("NOSQL_INJECTION")
    expect(ruleIds).toContain("WEAK_CIPHER_DEPRECATED")
  })

  test("installs executable .git/hooks/pre-commit, blocks staged secrets via scan --staged, and exports unified SECURITY_AUDIT.md", () => {
    const dir = makeTempDir("mitsu-hook-report-")
    try {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
      execFileSync("git", ["config", "user.email", "mitsu@test.local"], { cwd: dir, stdio: "ignore" })
      execFileSync("git", ["config", "user.name", "Mitsu Test"], { cwd: dir, stdio: "ignore" })

      const installed = installPreCommitHook(dir)
      expect(installed.ok).toBe(true)
      expect(installed.status).toBe("installed")
      const hookContent = fs.readFileSync(installed.hookPath!, "utf8")
      expect(hookContent).toContain(MITSU_HOOK_MARKER)
      expect(hookContent).toContain("mitsucode scan --staged")
      // Idempotent second install
      expect(installPreCommitHook(dir).status).toBe("already-installed")

      // Stage file with secret -> staged scan blocks (ok = false)
      const ghToken = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("")
      fs.writeFileSync(path.join(dir, "leak.ts"), `export const gh = "${ghToken}"\n`, "utf8")
      execFileSync("git", ["add", "leak.ts"], { cwd: dir })

      const scanRes = runStagedOrWorkspaceScan(dir, { staged: true })
      expect(scanRes.ok).toBe(false)
      expect(scanRes.blockingFindings.length).toBeGreaterThan(0)

      // Add a [DEPS] and [PROBE] finding as well, then export unified SECURITY_AUDIT.md
      const now = new Date().toISOString()
      mergeScanResults(
        dir,
        ["package.json"],
        [
          {
            id: "deps12345678",
            severity: "HIGH",
            category: "A06:2021 Vulnerable Components",
            ruleId: "DEPS_CVE_2024_0001",
            title: "CVE-2024-0001: demo@1.0.0",
            file: "package.json",
            lineStart: 3,
            lineEnd: 3,
            snippet: "demo@1.0.0 (npm) → fix: 1.0.1",
            description: "Vulnerable dependency",
            recommendation: "Upgrade demo to >= 1.0.1",
            status: "OPEN",
            source: "deps",
            createdAt: now,
            updatedAt: now,
          },
        ],
        "deps",
      )

      const exported = exportAuditReportMd(dir)
      expect(path.basename(exported.filePath)).toBe(SECURITY_AUDIT_MD_FILENAME)
      const md = fs.readFileSync(exported.filePath, "utf8")
      expect(md).toContain("# MitsuCode Security Audit Report")
      expect(md).toContain("| Severity | Open | Fixed | Ignored |")
      expect(md).toContain("### Findings by Scanner Source")
      expect(md).toContain("[LOCAL]")
      expect(md).toContain("[DEPS]")
      expect(md).toContain("[DOCKER]")
      expect(md).toContain("[PROBE]")
      expect(md).toContain("Remediation Steps")
      expect(md).not.toContain(ghToken) // Secret strictly masked!
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
