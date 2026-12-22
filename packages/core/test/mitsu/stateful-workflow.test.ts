import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  addAuditSessionNote,
  createAudit,
  formatAuditStateMarkdown,
  listAudits,
  loadAuditState,
  recordAuditCredLeak,
  transitionAuditVulnStatus,
  upsertAuditHost,
  upsertAuditVuln,
  useAudit,
} from "../../src/mitsu/audit-state.js"
import { AUTO_MODE_PHASES, getAutonomyMode, setAutonomyMode } from "../../src/mitsu/autonomy.js"
import { listKnowledgeTopics, loadKnowledge } from "../../src/mitsu/knowledge.js"
import { loadLocalLlmEndpoints, probeLocalLlmEndpoint } from "../../src/mitsu/local-llm.js"
import { ffuf_parse, nmap_parse, nuclei_parse, risk_graph_suggest, sqlmap_parse } from "../../src/mitsu/parsers.js"
import { buildSandboxDockerArgs, getSandboxConfig, runInDockerSandbox, setSandboxEnabled } from "../../src/mitsu/sandbox.js"
import { getSubagentPrompt, MITSU_SUBAGENTS } from "../../src/mitsu/subagents.js"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Block 3: Persistent Audit State", () => {
  test("creates, switches, persists hosts/vulns/creds/sessions, masks secrets, and exports markdown", () => {
    const auditsDir = makeTempDir("mitsu-audits-")
    createAudit("staging-api", auditsDir)
    createAudit("prod-check", auditsDir)
    expect(listAudits(auditsDir)).toEqual(["prod-check", "staging-api"])

    useAudit("staging-api", auditsDir)
    upsertAuditHost(
      {
        host: "api.staging.local",
        ip: "127.0.0.1",
        os: "Linux 6.x",
        ports: [{ port: 8080, protocol: "tcp", state: "open", service: "http", version: "nginx 1.25" }],
      },
      "staging-api",
      auditsDir,
    )
    const afterVuln = upsertAuditVuln(
      {
        host: "api.staging.local",
        service: "http",
        title: "Missing CSP header",
        severity: "MEDIUM",
        status: "suspected",
      },
      "staging-api",
      auditsDir,
    )
    const vulnId = afterVuln.vulns[0]!.id
    transitionAuditVulnStatus(vulnId, "confirmed", "Verified via curl -sI", "staging-api", auditsDir)
    recordAuditCredLeak(
      { type: "key", source: ".env.local", rawValue: "AKIA1234567890ABCDEF" },
      "staging-api",
      auditsDir,
    )
    addAuditSessionNote("localhost", "Verified API staging contour", "staging-api", auditsDir)

    const loaded = loadAuditState("staging-api", auditsDir)
    expect(loaded.hosts.length).toBe(1)
    expect(loaded.vulns[0]?.status).toBe("confirmed")
    expect(loaded.creds.length).toBe(1)
    expect(loaded.creds[0]?.maskedValue).not.toContain("AKIA1234567890ABCDEF")
    expect(loaded.sessions.length).toBe(1)

    const md = formatAuditStateMarkdown(loaded)
    expect(md).toContain("api.staging.local")
    expect(md).toContain("CONFIRMED")
  })
})

describe("Block 3: Output Parsers & Risk Graph", () => {
  test("parses nmap, nuclei, ffuf, and sqlmap outputs and suggests prioritized risk order", () => {
    const auditsDir = makeTempDir("mitsu-parsers-audits-")
    const workspace = makeTempDir("mitsu-parsers-ws-")

    const nmapOut = [
      "Nmap scan report for app.local (127.0.0.1)",
      "80/tcp   open  http    nginx 1.24",
      "6379/tcp open  redis   Redis 7.0",
      "OS details: Linux 6.1",
    ].join("\n")
    const hosts = nmap_parse(nmapOut, { auditName: "p1", auditsDir })
    expect(hosts.length).toBe(1)
    expect(hosts[0]?.ports.length).toBe(2)

    const nucleiOut = `[exposed-env] [http] [critical] http://app.local/.env`
    const nucleiFindings = nuclei_parse(nucleiOut, { workspaceRoot: workspace, auditName: "p1", auditsDir })
    expect(nucleiFindings.length).toBe(1)
    expect(nucleiFindings[0]?.severity).toBe("CRITICAL")

    const ffufJson = JSON.stringify({
      results: [{ url: "http://app.local/admin", status: 200, length: 512, input: { FUZZ: "admin" } }],
    })
    const ffufFindings = ffuf_parse(ffufJson, { workspaceRoot: workspace, auditName: "p1", auditsDir })
    expect(ffufFindings.length).toBe(1)
    expect(ffufFindings[0]?.severity).toBe("HIGH")

    const sqlmapOut = `testing URL 'http://app.local/items?id=1'\nParameter: id (GET)\nback-end DBMS: PostgreSQL`
    const sqlFindings = sqlmap_parse(sqlmapOut, { workspaceRoot: workspace, auditName: "p1", auditsDir })
    expect(sqlFindings.length).toBe(1)
    expect(sqlFindings[0]?.severity).toBe("CRITICAL")

    const state = loadAuditState("p1", auditsDir)
    const suggestions = risk_graph_suggest(state, [...nucleiFindings, ...ffufFindings, ...sqlFindings])
    expect(suggestions.length).toBeGreaterThan(0)
    expect(suggestions[0]?.severity).toBe("CRITICAL")
  })
})

describe("Block 3: Knowledge Packs, Subagents, /mode, /sandbox, Local LLM", () => {
  test("lazily loads all 5 Knowledge Packs and handles aliases and unknown topics", () => {
    const topics = listKnowledgeTopics()
    expect(topics.length).toBe(5)
    for (const t of topics) {
      const loaded = loadKnowledge(t.id)
      expect(loaded.ok).toBe(true)
      expect(loaded.content.length).toBeGreaterThan(80)
    }
    expect(loadKnowledge("yara").ok).toBe(true)
    expect(loadKnowledge("nonexistent-topic").ok).toBe(false)
  })

  test("registers 4 specialized subagents with lazy prompts", () => {
    expect(MITSU_SUBAGENTS.map((s) => s.id)).toEqual(["repro-builder", "verifier", "hardening", "critic"])
    for (const spec of MITSU_SUBAGENTS) {
      const prompt = getSubagentPrompt(spec.id)
      expect(prompt.length).toBeGreaterThan(60)
    }
  })

  test("persists /mode guided|auto|free", () => {
    const ws = makeTempDir("mitsu-mode-")
    expect(getAutonomyMode(ws)).toBe("guided")
    setAutonomyMode(ws, "auto")
    expect(getAutonomyMode(ws)).toBe("auto")
    expect(AUTO_MODE_PHASES).toEqual(["inventory", "scan", "verify", "critic"])
    setAutonomyMode(ws, "free")
    expect(getAutonomyMode(ws)).toBe("free")
  })

  test("configures /sandbox and builds hardened read-only Docker args", () => {
    const ws = makeTempDir("mitsu-sandbox-")
    expect(getSandboxConfig(ws).enabled).toBe(false)
    setSandboxEnabled(ws, true)
    expect(getSandboxConfig(ws).enabled).toBe(true)

    const args = buildSandboxDockerArgs(ws, ["sh", "-c", "echo ok"])
    expect(args).toContain("--read-only")
    expect(args).toContain("--network=none")
    expect(args).toContain("--cap-drop=ALL")
    expect(args).toContain("--security-opt=no-new-privileges:true")

    const run = runInDockerSandbox(ws, ["echo", "ok"], {
      execImpl: () => ({ status: 0, stdout: "ok\n", stderr: "" }),
    })
    expect(run.ok).toBe(true)
    expect(run.stdout.trim()).toBe("ok")
  })

  test("probes local OpenAI-compatible LLM endpoints (Ollama/vLLM/LM Studio)", async () => {
    const cfgDir = makeTempDir("mitsu-llm-")
    const endpoints = loadLocalLlmEndpoints(cfgDir)
    expect(endpoints.some((e) => e.id === "ollama" && e.baseUrl === "http://localhost:11434/v1")).toBe(true)

    const probe = await probeLocalLlmEndpoint(endpoints[0]!, {
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:7b" }] }), { status: 200 })) as typeof fetch,
    })
    expect(probe.reachable).toBe(true)
    expect(probe.models).toEqual(["qwen2.5-coder:7b"])
  })
})
