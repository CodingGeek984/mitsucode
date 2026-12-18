import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import { exportSecurityReport } from "../../src/mitsu/report.js"
import { mergeScanResults, updateFindingStatus } from "../../src/mitsu/findings-store.js"
import { scanContent } from "../../src/mitsu/scanner.js"
import { logGuardEvent, setGuardMode } from "../../src/mitsu/guardrails.js"
import { initScopeConfig, logScopeEvent } from "../../src/mitsu/scope.js"

describe("mitsu/report", () => {
  test("exports Markdown and JSON security audit reports with all sections, masked secrets, and runtime logs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-report-test-"))
    try {
      setGuardMode("STRICT", tmp)
      initScopeConfig(tmp)

      const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz123456"
      const findings = scanContent(
        "src/api.ts",
        [
          `const key = "${secret}"`,
          "const out = eval(input)",
          "const token = Math.random().toString(36)",
        ].join("\n"),
      )
      const merged = mergeScanResults(tmp, ["src/api.ts"], findings, "static")
      const evalFinding = merged.findings.find((f) => f.ruleId === "CODE_INJECTION_EVAL")!
      updateFindingStatus(tmp, evalFinding.id, "FIXED")

      logGuardEvent(tmp, {
        mode: "STRICT",
        level: "DANGER",
        ruleId: "DESTRUCTIVE_RM_SYSTEM",
        reason: "Blocked rm -rf /",
        matched: "rm -rf /",
        command: "rm -rf /",
        outcome: "BLOCKED",
      })
      logScopeEvent(tmp, {
        mode: "LOCKED",
        action: "read",
        targetPath: ".env",
        rule: "DENY_PATH(**/.env)",
        reason: "Secret file denied",
        allowed: false,
      })

      const fixedDate = new Date(2026, 11, 16, 14, 30, 0)
      const mdReport = exportSecurityReport(tmp, "md", fixedDate)
      expect(mdReport.filePath).toEndWith(path.join(".mitsucode", "reports", "mitsucode-report-2026-12-16-1430.md"))
      expect(fs.existsSync(mdReport.filePath)).toBe(true)
      expect(mdReport.data.verdict).toBe("CRITICAL RISK")

      const md = fs.readFileSync(mdReport.filePath, "utf8")
      expect(md).toContain("# MitsuCode Security Audit Report")
      expect(md).toContain("## Executive Summary")
      expect(md).toContain("CRITICAL RISK")
      expect(md).toContain("## Open Vulnerabilities")
      expect(md).toContain("## Remediated Issues")
      expect(md).toContain("## Runtime Security Events")
      expect(md).toContain("Guardrails Blocked (DANGER)**: 1")
      expect(md).toContain("Scope Lock Blocked**: 1")
      expect(md).not.toContain(secret)

      const jsonReport = exportSecurityReport(tmp, "json", fixedDate)
      expect(jsonReport.filePath).toEndWith(path.join(".mitsucode", "reports", "mitsucode-report-2026-12-16-1430.json"))
      const parsed = JSON.parse(fs.readFileSync(jsonReport.filePath, "utf8")) as {
        verdict: string
        guardMode: string
        openFindings: unknown[]
        remediatedFindings: unknown[]
        runtimeEvents: { guardBlocked: number; scopeBlocked: number }
      }
      expect(parsed.verdict).toBe("CRITICAL RISK")
      expect(parsed.guardMode).toBe("STRICT")
      expect(parsed.openFindings.length).toBe(2)
      expect(parsed.remediatedFindings.length).toBe(1)
      expect(parsed.runtimeEvents.guardBlocked).toBe(1)
      expect(parsed.runtimeEvents.scopeBlocked).toBe(1)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("returns PASS verdict when no open vulnerabilities exist", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-report-pass-"))
    try {
      const report = exportSecurityReport(tmp, "md")
      expect(report.data.verdict).toBe("PASS")
      expect(fs.readFileSync(report.filePath, "utf8")).toContain("**PASS**")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
