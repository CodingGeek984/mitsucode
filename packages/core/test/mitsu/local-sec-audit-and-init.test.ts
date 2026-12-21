import { describe, expect, test } from "bun:test"
import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { Effect } from "effect"
import {
  compileGitignore,
  MAX_SCAN_FILE_BYTES,
  scanContent,
  scanFile,
} from "@mitsucode/core/mitsu/scanner"
import { collectWorkspaceFiles, runLocalProjectScan } from "@mitsucode/core/mitsu/auto-audit"
import { loadFindings } from "@mitsucode/core/mitsu/findings-store"
import {
  analyzeProject,
  buildMitsuProjectInstructions,
  executeInitCommand,
  generateMitsuMd,
  MAX_MITSU_CONTEXT_CHARS,
  MITSU_MD_FILENAME,
  readMitsuContext,
} from "@mitsucode/core/mitsu/project-init"

describe("mitsu/scanner zero-token local Sec-Audit upgrades", () => {
  test("detects OpenRouter, Telegram, GitHub PAT, AWS, Google, OpenAI, private keys, and masks secrets", () => {
    const openrouterKey = "sk-or-v1-1234567890abcdef1234567890abcdef12345678"
    const telegramToken = "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw12"
    const ghPat = "github_pat_11ABCDEFG0123456789_abcdefghijklmnop"
    const awsKey = "AKIAIOSFODNN7EXAMPLE"
    const awsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
    const googleKey = "AIzaSyD1234567890abcdefghijklmnopqrstuv"

    const code = [
      `const orKey = "${openrouterKey}"`,
      `const tg = "${telegramToken}"`,
      `const gh = "${ghPat}"`,
      `const aws = "${awsKey}"`,
      `const AWS_SECRET_ACCESS_KEY = "${awsSecret}"`,
      `const gkey = "${googleKey}"`,
      "const pem = '-----BEGIN OPENSSH PRIVATE KEY-----'",
    ].join("\n")

    const findings = scanContent("src/secrets.ts", code)
    const ruleIds = new Set(findings.map((f) => f.ruleId))
    expect(ruleIds.has("SECRET_OPENROUTER_KEY")).toBe(true)
    expect(ruleIds.has("SECRET_TELEGRAM_BOT_TOKEN")).toBe(true)
    expect(ruleIds.has("SECRET_GITHUB_TOKEN")).toBe(true)
    expect(ruleIds.has("SECRET_AWS_ACCESS_KEY")).toBe(true)
    expect(ruleIds.has("SECRET_AWS_SECRET_KEY")).toBe(true)
    expect(ruleIds.has("SECRET_GOOGLE_API_KEY")).toBe(true)
    expect(ruleIds.has("SECRET_PRIVATE_KEY")).toBe(true)

    for (const f of findings) {
      expect(f.source).toBe("static")
      expect(f.severity).toBe("CRITICAL")
      expect(f.snippet).not.toContain(openrouterKey)
      expect(f.snippet).not.toContain(telegramToken)
      expect(f.snippet).not.toContain(ghPat)
      expect(f.snippet).not.toContain(awsSecret)
      expect(f.snippet).not.toContain(googleKey)
    }
  })

  test("detects dangerous patterns: new Function, spawn shell:true, subprocess shell=True, verify=False, dangerouslySetInnerHTML, chmod 777, CORS headers", () => {
    const tsCode = [
      'const fn = new Function("a", userCode)',
      'spawn("sh", ["-c", cmd], { shell: true })',
      "return <div dangerouslySetInnerHTML={{ __html: html }} />",
      'fs.chmodSync("/tmp/app.sh", 0o777)',
      'res.setHeader("Access-Control-Allow-Origin", "*")',
      'res.setHeader("Access-Control-Allow-Credentials", "true")',
    ].join("\n")
    const tsFindings = scanContent("src/handler.tsx", tsCode)
    const tsRules = new Set(tsFindings.map((f) => f.ruleId))
    expect(tsRules.has("CODE_INJECTION_EVAL")).toBe(true)
    expect(tsRules.has("COMMAND_INJECTION")).toBe(true)
    expect(tsRules.has("XSS_UNSAFE_HTML")).toBe(true)
    expect(tsRules.has("DANGEROUS_PERMISSIONS")).toBe(true)
    expect(tsRules.has("CORS_WILDCARD_CREDENTIALS")).toBe(true)

    const pyCode = [
      "import subprocess, requests",
      'subprocess.run(f"ls {user_dir}", shell=True)',
      'requests.get("https://internal.api", verify=False)',
    ].join("\n")
    const pyFindings = scanContent("scripts/fetch.py", pyCode)
    const pyRules = new Set(pyFindings.map((f) => f.ruleId))
    expect(pyRules.has("COMMAND_INJECTION")).toBe(true)
    expect(pyRules.has("TLS_VERIFICATION_DISABLED")).toBe(true)
  })

  test("avoids false positives on model.eval(), placeholders, .env.example, and mitsu-ignore lines", () => {
    const cleanFixtures = [
      "model.eval()",
      'const JWT_SECRET = process.env.JWT_SECRET',
      'const API_SECRET = "your_api_key_placeholder"',
      'const x = eval(knownSafe) // mitsu-ignore',
    ].join("\n")
    expect(scanContent("src/clean.ts", cleanFixtures)).toHaveLength(0)

    const envExample = [
      "OPENAI_API_KEY=sk-proj-example1234567890123456789012345",
      "JWT_SECRET=changeme",
    ].join("\n")
    expect(scanContent(".env.example", envExample)).toHaveLength(0)
    expect(scanContent(".env.sample", envExample)).toHaveLength(0)
  })

  test("respects .gitignore, skips oversized/binary/dist/node_modules, and catches committed .env in /scan", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-local-scan-test-"))
    try {
      // Initialize real git repo to test committed .env detection
      execFileSync("git", ["init", "-q"], { cwd: tmp })
      execFileSync("git", ["config", "user.email", "test@mitsucode.dev"], { cwd: tmp })
      execFileSync("git", ["config", "user.name", "Mitsu Test"], { cwd: tmp })

      fs.writeFileSync(
        path.join(tmp, ".gitignore"),
        ["ignored_dir/", "*.generated.ts", "!keep.generated.ts", ".env"].join("\n") + "\n",
      )

      const matcher = compileGitignore(fs.readFileSync(path.join(tmp, ".gitignore"), "utf8"))
      expect(matcher.isIgnored("ignored_dir/leak.ts")).toBe(true)
      expect(matcher.isIgnored("foo.generated.ts")).toBe(true)
      expect(matcher.isIgnored("keep.generated.ts")).toBe(false)

      // Ignored dir with vulnerability — MUST be skipped
      fs.mkdirSync(path.join(tmp, "ignored_dir"), { recursive: true })
      fs.writeFileSync(path.join(tmp, "ignored_dir", "leak.ts"), "eval(x)\n")

      // Ignored glob file — MUST be skipped
      fs.writeFileSync(path.join(tmp, "auto.generated.ts"), "eval(x)\n")

      // Negated file — MUST be scanned
      fs.writeFileSync(path.join(tmp, "keep.generated.ts"), "const r = eval(userInput)\n")

      // dist/ & node_modules/ — MUST be skipped
      fs.mkdirSync(path.join(tmp, "dist"), { recursive: true })
      fs.writeFileSync(path.join(tmp, "dist", "bundle.js"), "eval(x)\n")
      fs.mkdirSync(path.join(tmp, "node_modules", "pkg"), { recursive: true })
      fs.writeFileSync(path.join(tmp, "node_modules", "pkg", "index.js"), "eval(x)\n")

      // Oversized file (> MAX_SCAN_FILE_BYTES) — MUST be skipped
      fs.writeFileSync(
        path.join(tmp, "huge.ts"),
        "eval(x)\n" + "a".repeat(MAX_SCAN_FILE_BYTES + 1024),
      )

      // Committed .env (force-added to git despite .gitignore!) — MUST be caught
      fs.writeFileSync(path.join(tmp, ".env"), "DATABASE_URL=postgres://admin:secret123@prod:5432/db\n")
      execFileSync("git", ["add", "-f", ".env"], { cwd: tmp })

      // Safe .env.example — MUST NOT produce findings
      fs.writeFileSync(path.join(tmp, ".env.example"), "DATABASE_URL=postgres://user:pass@localhost/db\n")

      const files = collectWorkspaceFiles(tmp)
      expect(files).toContain("keep.generated.ts")
      expect(files).toContain(".env")
      expect(files).not.toContain("ignored_dir/leak.ts")
      expect(files).not.toContain("auto.generated.ts")
      expect(files).not.toContain("dist/bundle.js")
      expect(files).not.toContain("huge.ts")

      expect(scanFile(tmp, path.join(tmp, "huge.ts"))).toHaveLength(0)

      const report = await runLocalProjectScan(tmp)
      expect(report.message).toContain("[LOCAL Scan]")
      expect(report.message).toContain("0 tokens")
      expect(report.summary.critical).toBeGreaterThanOrEqual(1)
      expect(report.summary.high).toBeGreaterThanOrEqual(1)

      const stored = loadFindings(tmp)
      expect(stored.some((f) => f.ruleId === "COMMITTED_ENV_FILE" && f.file === ".env" && f.source === "static")).toBe(
        true,
      )
      expect(
        stored.some((f) => f.ruleId === "CODE_INJECTION_EVAL" && f.file === "keep.generated.ts" && f.source === "static"),
      ).toBe(true)
      expect(stored.some((f) => f.file === "ignored_dir/leak.ts")).toBe(false)
      expect(stored.some((f) => f.file === ".env.example")).toBe(false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe("mitsu/project-init (/init MITSU.md & bounded context)", () => {
  test("analyzes Node/Bun, Python, Go, and Rust projects and generates clean MITSU.md without overwriting unless --force", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-init-test-"))
    try {
      fs.writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify({
          name: "demo-app",
          description: "Fast demo web API",
          packageManager: "bun@1.4.4",
          scripts: {
            dev: "bun run src/index.ts",
            build: "bun build src/index.ts --outdir dist",
            test: "bun test",
            typecheck: "tsc --noEmit",
          },
          dependencies: {
            hono: "^4.0.0",
            zod: "^4.0.0",
          },
        }),
      )
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true })
      fs.mkdirSync(path.join(tmp, "tests"), { recursive: true })
      fs.mkdirSync(path.join(tmp, "node_modules"), { recursive: true })

      const profile = analyzeProject(tmp)
      expect(profile.name).toBe("demo-app")
      expect(profile.packageManager).toBe("bun")
      expect(profile.stacks).toContain("Hono")
      expect(profile.stacks).toContain("Zod")
      expect(profile.commands.some((c) => c.command === "bun run test")).toBe(true)
      expect(profile.directories.map((d) => d.name)).toContain("src/")
      expect(profile.directories.map((d) => d.name)).not.toContain("node_modules/")

      // First /init creates MITSU.md
      const created = executeInitCommand(tmp)
      expect(created.ok).toBe(true)
      expect(created.status).toBe("created")
      expect(fs.existsSync(path.join(tmp, MITSU_MD_FILENAME))).toBe(true)
      const content = fs.readFileSync(path.join(tmp, MITSU_MD_FILENAME), "utf8")
      expect(content).toContain("# demo-app — MITSU.md")
      expect(content).toContain("bun run test")
      expect(content).toContain("`src/`")

      // Second /init without --force refuses to overwrite custom edits
      fs.writeFileSync(path.join(tmp, MITSU_MD_FILENAME), "# Custom User Notes\nKeep me!\n", "utf8")
      const skipped = executeInitCommand(tmp)
      expect(skipped.ok).toBe(false)
      expect(skipped.status).toBe("exists")
      expect(fs.readFileSync(path.join(tmp, MITSU_MD_FILENAME), "utf8")).toContain("Keep me!")

      // /init --force overwrites cleanly
      const forced = executeInitCommand(tmp, "--force")
      expect(forced.ok).toBe(true)
      expect(forced.status).toBe("overwritten")
      expect(fs.readFileSync(path.join(tmp, MITSU_MD_FILENAME), "utf8")).toContain("# demo-app — MITSU.md")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("detects pyproject.toml, go.mod, and Cargo.toml stacks", () => {
    const pyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-init-py-"))
    const goDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-init-go-"))
    const rsDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-init-rs-"))
    try {
      fs.writeFileSync(
        path.join(pyDir, "pyproject.toml"),
        '[project]\nname = "api-py"\ndependencies = ["fastapi", "pytest", "ruff"]\n',
      )
      const py = analyzeProject(pyDir)
      expect(py.name).toBe("api-py")
      expect(py.stacks).toContain("Python")
      expect(py.stacks).toContain("FastAPI")
      expect(py.commands.some((c) => c.command === "pytest")).toBe(true)

      fs.writeFileSync(path.join(goDir, "go.mod"), "module github.com/acme/service-go\n\ngo 1.23\n")
      const go = analyzeProject(goDir)
      expect(go.name).toBe("service-go")
      expect(go.stacks).toContain("Go")
      expect(go.commands.some((c) => c.command === "go test ./...")).toBe(true)

      fs.writeFileSync(path.join(rsDir, "Cargo.toml"), '[package]\nname = "engine-rs"\nedition = "2021"\n')
      const rs = analyzeProject(rsDir)
      expect(rs.name).toBe("engine-rs")
      expect(rs.stacks).toContain("Rust")
      expect(rs.commands.some((c) => c.command === "cargo test")).toBe(true)
    } finally {
      fs.rmSync(pyDir, { recursive: true, force: true })
      fs.rmSync(goDir, { recursive: true, force: true })
      fs.rmSync(rsDir, { recursive: true, force: true })
    }
  })

  test("reads MITSU.md into session instructions and bounds oversized files to MAX_MITSU_CONTEXT_CHARS", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-context-test-"))
    try {
      // Missing MITSU.md -> returns undefined / empty instructions
      expect(readMitsuContext(tmp)).toBeUndefined()
      expect(buildMitsuProjectInstructions([tmp])).toHaveLength(0)

      // Normal MITSU.md -> loaded intact into instructions
      generateMitsuMd(tmp)
      const normal = readMitsuContext(tmp)
      expect(normal).toBeDefined()
      expect(normal!.truncated).toBe(false)
      const list = buildMitsuProjectInstructions([tmp])
      expect(list).toHaveLength(1)
      const readVal = await Effect.runPromise(list[0]!.read)
      expect(readVal).toMatchObject({ path: path.join(tmp, MITSU_MD_FILENAME) })

      // Oversized MITSU.md -> strictly bounded to MAX_MITSU_CONTEXT_CHARS
      fs.writeFileSync(path.join(tmp, MITSU_MD_FILENAME), "# Huge\n" + "x".repeat(MAX_MITSU_CONTEXT_CHARS * 3), "utf8")
      const bounded = readMitsuContext(tmp)
      expect(bounded).toBeDefined()
      expect(bounded!.truncated).toBe(true)
      expect(bounded!.content.length).toBeLessThanOrEqual(MAX_MITSU_CONTEXT_CHARS)
      expect(bounded!.content).toContain("truncated")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
