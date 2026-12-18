import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { maskSecret, scanContent, shouldIgnoreFile } from "../../src/mitsu/scanner.js"
import {
  buildHardeningPrompt,
  clearFixedFindings,
  filterFindings,
  getOpenSummary,
  loadFindings,
  mergeScanResults,
  sortFindings,
  updateFindingStatus,
} from "../../src/mitsu/findings-store.js"
import { parseDeepAuditFindings, recordModifiedFile, runAutoAudit } from "../../src/mitsu/auto-audit.js"

describe("mitsu/scanner", () => {
  test("detects SQL injection via template interpolation and string concatenation", () => {
    const code = [
      'const q1 = `SELECT * FROM users WHERE id = ${userId}`',
      'const q2 = "DELETE FROM sessions WHERE token = " + req.query.token',
    ].join("\n")
    const findings = scanContent("src/db.ts", code)
    expect(findings.filter((f) => f.ruleId === "SQL_INJECTION").length).toBe(2)
    expect(findings[0]!.severity).toBe("CRITICAL")
  })

  test("detects hardcoded secrets and masks raw secret values in snippet", () => {
    const openaiKey = "sk-proj-abcdefghijklmnopqrstuvwxyz123456"
    const ghToken = "ghp_1234567890abcdefghijklmnop1234"
    const jwtLine = 'const JWT_SECRET = "super_secret_prod_signing_key_99"'
    const code = [`const apiKey = "${openaiKey}"`, `const gh = "${ghToken}"`, jwtLine].join("\n")

    const findings = scanContent("src/config.ts", code)
    expect(findings.length).toBe(3)
    for (const item of findings) {
      expect(item.severity).toBe("CRITICAL")
      expect(item.snippet).toContain("***REDACTED***")
      expect(item.snippet).not.toContain(openaiKey)
      expect(item.snippet).not.toContain(ghToken)
      expect(item.snippet).not.toContain("super_secret_prod_signing_key_99")
    }
    expect(maskSecret("-----BEGIN RSA PRIVATE KEY-----")).toContain("[REDACTED]")
  })

  test("detects eval, command injection, XSS, weak crypto, disabled TLS, and CORS wildcard+credentials", () => {
    const code = [
      "const res = eval(userInput)",
      "execSync(`ls ${dir}`)",
      "el.innerHTML = payload",
      'const hash = crypto.createHash("md5").update(password).digest("hex")',
      "const token = Math.random().toString(36)",
      "const agent = new https.Agent({ rejectUnauthorized: false })",
      'app.use(cors({ origin: "*", credentials: true }))',
      "fs.readFileSync(path.join('/data', req.params.file))",
    ].join("\n")
    const findings = scanContent("src/server.ts", code)
    const rules = new Set(findings.map((f) => f.ruleId))
    expect(rules.has("CODE_INJECTION_EVAL")).toBe(true)
    expect(rules.has("COMMAND_INJECTION")).toBe(true)
    expect(rules.has("XSS_UNSAFE_HTML")).toBe(true)
    expect(rules.has("WEAK_PASSWORD_HASH")).toBe(true)
    expect(rules.has("INSECURE_RANDOM_TOKEN")).toBe(true)
    expect(rules.has("TLS_VERIFICATION_DISABLED")).toBe(true)
    expect(rules.has("CORS_WILDCARD_CREDENTIALS")).toBe(true)
    expect(rules.has("PATH_TRAVERSAL_USER_INPUT")).toBe(true)
  })

  test("returns 0 findings for clean code and ignores lockfiles, node_modules, .mitsucode, and clean markdown", () => {
    const clean = [
      "export function add(a: number, b: number) {",
      "  return a + b",
      "}",
      'const query = db.prepare("SELECT * FROM users WHERE id = ?").get(userId)',
    ].join("\n")
    expect(scanContent("src/math.ts", clean)).toHaveLength(0)
    expect(shouldIgnoreFile("node_modules/pkg/index.js")).toBe(true)
    expect(shouldIgnoreFile(".mitsucode/findings.json")).toBe(true)
    expect(shouldIgnoreFile("package-lock.json")).toBe(true)
    expect(shouldIgnoreFile("assets/logo.png")).toBe(true)
    expect(scanContent("README.md", "# Docs\nUse `eval(x)` carefully in prose.")).toHaveLength(0)
  })
})

describe("mitsu/findings-store & auto-audit", () => {
  test("deduplicates by id, preserves IGNORED, auto-marks resolved findings as FIXED, sorts, filters, and builds hardening prompt", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-findings-test-"))
    try {
      const vulnCode = [
        "const a = eval(x)",
        'const q = `SELECT * FROM users WHERE id = ${id}`',
        "const token = Math.random().toString(36)",
      ].join("\n")
      const initial = scanContent("src/app.ts", vulnCode)
      expect(initial.length).toBe(3)

      const first = mergeScanResults(tmp, ["src/app.ts"], initial, "static")
      expect(first.open.length).toBe(3)

      // Summary & sorting (CRITICAL -> HIGH -> MEDIUM)
      const summary = getOpenSummary(first.findings)
      expect(summary).toEqual({ total: 3, critical: 1, high: 1, medium: 1, low: 0 })
      const sorted = sortFindings(first.findings)
      expect(sorted.map((f) => f.severity)).toEqual(["CRITICAL", "HIGH", "MEDIUM"])

      // Filter CRIT+HIGH
      expect(filterFindings(sorted, "CRIT+HIGH").length).toBe(2)

      // Mark eval finding as IGNORED — rescan must NOT reset it back to OPEN
      const evalFinding = sorted.find((f) => f.ruleId === "CODE_INJECTION_EVAL")!
      updateFindingStatus(tmp, evalFinding.id, "IGNORED")
      const second = mergeScanResults(tmp, ["src/app.ts"], initial, "static")
      const reloadedEval = second.findings.find((f) => f.id === evalFinding.id)!
      expect(reloadedEval.status).toBe("IGNORED")

      // Fix SQLi in file -> rescan automatically marks SQLi as FIXED
      const patched = scanContent("src/app.ts", ["const a = eval(x)", "const token = Math.random().toString(36)"].join("\n"))
      const third = mergeScanResults(tmp, ["src/app.ts"], patched, "static")
      const sqli = third.findings.find((f) => f.ruleId === "SQL_INJECTION")!
      expect(sqli.status).toBe("FIXED")
      expect(third.resolved.some((f) => f.id === sqli.id)).toBe(true)

      // Sorting puts OPEN first, then FIXED, then IGNORED
      const ordered = loadFindings(tmp)
      expect(ordered.map((f) => f.status)).toEqual(["OPEN", "FIXED", "IGNORED"])

      // Hardening prompt contains file, lines, snippet, and recommendation
      const prompt = buildHardeningPrompt(sqli)
      expect(prompt).toContain("src/app.ts")
      expect(prompt).toContain("SQL_INJECTION")
      expect(prompt).toContain(sqli.recommendation)

      // Clear FIXED and IGNORED leaves only OPEN
      const remaining = clearFixedFindings(tmp)
      expect(remaining.length).toBe(1)
      expect(remaining[0]!.status).toBe("OPEN")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("runAutoAudit works in non-git workspaces via tracked modified files and parses deep audit JSON", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-auto-audit-test-"))
    try {
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true })
      const file = path.join(tmp, "src", "auth.ts")
      fs.writeFileSync(file, 'export const q = `SELECT * FROM users WHERE email = ${email}`\n')
      recordModifiedFile(tmp, file)

      const report = await runAutoAudit(tmp)
      expect(report.scannedFiles).toEqual(["src/auth.ts"])
      expect(report.summary.critical).toBe(1)
      expect(report.message).toContain("[Auto-Audit] Found: 1 CRITICAL")

      const deep = parseDeepAuditFindings(
        '```json\n[{"severity":"HIGH","category":"A01:2021 Broken Access Control","ruleId":"IDOR","title":"Missing owner check","file":"src/auth.ts","lineStart":1,"lineEnd":1,"snippet":"getUser(id)","description":"No authorization check","recommendation":"Verify req.user.id"}]\n```',
      )
      expect(deep.length).toBe(1)
      expect(deep[0]!.source).toBe("sec-audit")
      expect(deep[0]!.ruleId).toBe("IDOR")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
