import { describe, expect, test } from "bun:test"
import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { Message, ToolCallPart, ToolResultPart } from "@mitsucode/ai/effect"
import { Effect } from "effect"
import {
  buildPinnedFilesInstructions,
  executeToolCallsWithReadOnlyBatching,
  formatPinsReport,
  pinFile,
  pruneModelMessages,
  unpinFile,
} from "../../src/mitsu/context-pins.js"
import {
  detectVerifyCommands,
  evaluateVerifyLoopStep,
  getVerifyConfig,
  MAX_VERIFY_ITERATIONS,
  resetVerifyLoop,
  runVerification,
  setVerifyConfig,
} from "../../src/mitsu/verify.js"
import {
  executeGitCommit,
  generateConventionalCommitMessage,
  prepareCommit,
  prepareReview,
} from "../../src/mitsu/git-workflow.js"
import { loadSlashMacros, renderMacroTemplate } from "../../src/mitsu/macros.js"
import { loadFindings } from "../../src/mitsu/findings-store.js"

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function initGitRepo(dir: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "mitsu@test.local"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "Mitsu Test"], { cwd: dir, stdio: "ignore" })
}

function makeToolStep(
  id: string,
  name: string,
  input: Record<string, unknown>,
  output: string,
): [Message, Message] {
  const assistant = Message.make({
    id: `asst_${id}`,
    role: "assistant",
    content: [ToolCallPart.make({ id: `call_${id}`, name, input })],
  })
  const tool = Message.tool(
    ToolResultPart.make({
      id: `call_${id}`,
      name,
      result: { type: "text", value: output },
    }),
  )
  return [assistant, tool]
}

describe("Block 1: Smart Output Pruning & /pin context protection", () => {
  test("prunes old heavy tool logs (>4 steps ago), preserves recent 4 steps, preserves pinned files, and deduplicates older reads", () => {
    const dir = makeTempDir("mitsu-prune-")
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true })
      fs.writeFileSync(path.join(dir, "src", "pinned.ts"), "export const PINNED = true\n", "utf8")
      fs.writeFileSync(path.join(dir, "src", "repeat.ts"), "export const v = 1\n", "utf8")
      fs.writeFileSync(path.join(dir, ".env"), "SECRET=supersecretvalue123\n", "utf8")

      // /pin blocks .env and accepts valid workspace file
      const envPin = pinFile(dir, ".env")
      expect(envPin.ok).toBe(false)
      const okPin = pinFile(dir, "src/pinned.ts")
      expect(okPin.ok).toBe(true)
      expect(okPin.pins).toEqual(["src/pinned.ts"])
      expect(formatPinsReport(dir).message).toContain("src/pinned.ts")

      const heavyLog = [
        "Running build for src/app.ts...",
        ...Array.from({ length: 120 }, (_, i) => `info line ${i}: compiling chunk_${i}.js`),
        "src/app.ts:42:10 - error TS2322: Type 'string' is not assignable to type 'number'.",
        "Exit code: 2",
      ].join("\n")
      expect(heavyLog.length).toBeGreaterThan(2500)

      const heavyPinnedRead = "export const IMPORTANT = 1;\n" + "// line\n".repeat(450)
      const dupReadOld = "export const OLD_CONTENT = true;\n" + "// filler\n".repeat(120)
      const dupReadNew = "export const NEW_CONTENT = true;\n"
      const recentHeavy = "RECENT_HEAVY_MARKER\n" + "x".repeat(3200)

      // 7 assistant steps total -> steps 0, 1, 2 are older than last 4; steps 3, 4, 5, 6 are recent 4
      const messages: Message[] = [
        Message.make({ id: "u1", role: "user", content: "Build and check" }),
        ...makeToolStep("0", "shell", { command: "bun run build" }, heavyLog),
        ...makeToolStep("1", "read", { filePath: "src/pinned.ts" }, heavyPinnedRead),
        ...makeToolStep("2", "read", { filePath: "src/repeat.ts" }, dupReadOld),
        // Last 4 steps (indices 3..6)
        ...makeToolStep("3", "shell", { command: "bun test" }, recentHeavy),
        ...makeToolStep("4", "read", { filePath: "src/repeat.ts" }, dupReadNew),
        ...makeToolStep("5", "grep", { pattern: "foo" }, "match"),
        ...makeToolStep("6", "glob", { pattern: "*.ts" }, "src/app.ts"),
      ]

      const { messages: pruned, stats } = pruneModelMessages(messages, {
        workspaceRoot: dir,
        keepRecentSteps: 4,
        thresholdChars: 2500,
      })

      expect(stats.prunedCount).toBe(2) // step 0 heavy log + step 2 duplicate read
      expect(stats.deduplicatedReads).toBe(1)
      expect(stats.preservedPinned).toBe(1)
      expect(stats.charsAfter).toBeLessThan(stats.charsBefore)

      const toolTextAt = (msgIdx: number): string => {
        const msg = pruned[msgIdx]!
        if (msg.role !== "tool") throw new Error("Expected tool message")
        const part = msg.content[0]!
        if (part.result.type !== "text" || typeof part.result.value !== "string")
          throw new Error("Expected text result")
        return part.result.value
      }

      // Step 0 (index 2): pruned, keeps header, exit code, path, and TS error line
      const step0Text = toolTextAt(2)
      expect(step0Text.length).toBeLessThan(heavyLog.length)
      expect(step0Text).toContain("tool=shell")
      expect(step0Text).toContain("exitCode=2")
      expect(step0Text).toContain("src/app.ts:42:10")
      expect(step0Text).toContain("TS2322")

      // Step 1 (index 4): pinned file NOT pruned!
      expect(toolTextAt(4)).toBe(heavyPinnedRead)

      // Step 2 (index 6): duplicate older read collapsed!
      expect(toolTextAt(6)).toContain("Pruned duplicate read")
      expect(toolTextAt(6)).toContain("src/repeat.ts")

      // Step 3 (index 8): inside last 4 steps -> untouched despite > 2500 chars!
      expect(toolTextAt(8)).toBe(recentHeavy)

      // Pinned files instructions survive compaction by rendering <pinned-files>
      const instructions = buildPinnedFilesInstructions(dir)
      expect(instructions).toHaveLength(1)
      const pinData = Effect.runSync(instructions[0]!.read)
      const rendered = instructions[0]!.initial(pinData as never) ?? ""
      expect(rendered).toContain("<pinned-files>")
      expect(rendered).toContain("src/pinned.ts")
      expect(rendered).toContain("export const PINNED = true")

      // /unpin removes file
      const unpinned = unpinFile(dir, "src/pinned.ts")
      expect(unpinned.ok).toBe(true)
      expect(unpinned.pins).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("executes read-only tools (read, grep, glob, list) concurrently via Promise.all", async () => {
    const started: string[] = []
    let activeReadOnly = 0
    let maxConcurrentReadOnly = 0

    const calls = [
      { name: "read", id: "1" },
      { name: "grep", id: "2" },
      { name: "glob", id: "3" },
      { name: "list", id: "4" },
      { name: "edit", id: "5" },
    ]

    const results = await executeToolCallsWithReadOnlyBatching(calls, async (call) => {
      started.push(call.id)
      if (call.name !== "edit") {
        activeReadOnly++
        maxConcurrentReadOnly = Math.max(maxConcurrentReadOnly, activeReadOnly)
        await new Promise((r) => setTimeout(r, 25))
        activeReadOnly--
      }
      return call.id
    })

    expect(results).toEqual(["1", "2", "3", "4", "5"])
    expect(maxConcurrentReadOnly).toBe(4)
    expect(started[4]).toBe("5") // mutating edit ran after the read-only batch completed
  })
})

describe("Block 1: /verify auto-loop & hard iteration ceiling", () => {
  test("detects checks from MITSU.md, package.json, pyproject.toml, and go.mod", () => {
    const dir = makeTempDir("mitsu-verify-detect-")
    try {
      // package.json
      fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({
          name: "demo",
          scripts: { typecheck: "tsc --noEmit", lint: "oxlint", test: "bun test" },
        }),
        "utf8",
      )
      fs.writeFileSync(path.join(dir, "bun.lock"), "", "utf8")
      const nodeChecks = detectVerifyCommands(dir)
      expect(nodeChecks.map((c) => c.command)).toEqual(["bun run typecheck", "bun run lint", "bun run test"])

      // MITSU.md overrides config detection
      fs.writeFileSync(
        path.join(dir, "MITSU.md"),
        "# Project\n## Commands\n- **verify**: `bun run fast-check`\n",
        "utf8",
      )
      const mitsuChecks = detectVerifyCommands(dir)
      expect(mitsuChecks).toHaveLength(1)
      expect(mitsuChecks[0]!.command).toBe("bun run fast-check")
      expect(mitsuChecks[0]!.source).toBe("MITSU.md")

      // Python + Go detection
      const pyDir = makeTempDir("mitsu-verify-py-")
      try {
        fs.writeFileSync(path.join(pyDir, "pyproject.toml"), "[tool.ruff]\n[tool.pytest.ini_options]\n", "utf8")
        expect(detectVerifyCommands(pyDir).map((c) => c.command)).toEqual(["ruff check .", "pytest -q"])
      } finally {
        fs.rmSync(pyDir, { recursive: true, force: true })
      }

      const goDir = makeTempDir("mitsu-verify-go-")
      try {
        fs.writeFileSync(path.join(goDir, "go.mod"), "module example.com/app\n", "utf8")
        expect(detectVerifyCommands(goDir).map((c) => c.command)).toEqual(["go test ./..."])
      } finally {
        fs.rmSync(goDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("enforces hard ceiling of 3 iterations and reports 0-token pass", () => {
    const dir = makeTempDir("mitsu-verify-loop-")
    const cfgDir = makeTempDir("mitsu-verify-cfg-")
    const key = `session_${Date.now()}`
    try {
      const cfg = setVerifyConfig({ autoVerify: true, maxIterations: 99 }, cfgDir)
      expect(cfg.autoVerify).toBe(true)
      expect(cfg.maxIterations).toBe(MAX_VERIFY_ITERATIONS)
      expect(getVerifyConfig(cfgDir).autoVerify).toBe(true)

      // Passing check -> 0 tokens message
      const passRes = runVerification(dir, {
        commands: [{ label: "test", command: "fake-test", source: "custom" }],
        runner: () => ({ exitCode: 0, output: "all green", durationMs: 1400 }),
      })
      expect(passRes.ok).toBe(true)
      expect(passRes.summary).toContain("✓ Verified in 1.4s")
      expect(passRes.summary).toContain("0 tokens")
      expect(evaluateVerifyLoopStep(key, passRes).action).toBe("pass")

      // Failing checks -> strictly capped at 3 iterations
      const failRes = runVerification(dir, {
        commands: [{ label: "typecheck", command: "tsc --noEmit", source: "custom" }],
        runner: () => ({ exitCode: 1, output: "src/a.ts:10 - error TS2304: Cannot find name 'x'", durationMs: 500 }),
      })
      expect(failRes.ok).toBe(false)

      const d1 = evaluateVerifyLoopStep(key, failRes, 3)
      const d2 = evaluateVerifyLoopStep(key, failRes, 3)
      const d3 = evaluateVerifyLoopStep(key, failRes, 3)
      const d4 = evaluateVerifyLoopStep(key, failRes, 3)

      expect(d1.action).toBe("fix")
      expect(d1.iteration).toBe(1)
      expect(d1.prompt).toContain("TS2304")
      expect(d2.action).toBe("fix")
      expect(d2.iteration).toBe(2)
      expect(d3.action).toBe("fix")
      expect(d3.iteration).toBe(3)
      expect(d4.action).toBe("limit-reached")
      resetVerifyLoop(key)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(cfgDir, { recursive: true, force: true })
    }
  })
})

describe("Block 1: /review, /commit secret blocking, and .mitsu/commands/*.md macros", () => {
  test("/commit blocks staged secrets and populates findings store; allows clean commit", () => {
    const dir = makeTempDir("mitsu-git-workflow-")
    try {
      initGitRepo(dir)
      fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n", "utf8")
      execFileSync("git", ["add", "README.md"], { cwd: dir })
      execFileSync("git", ["commit", "-m", "chore: init"], { cwd: dir, stdio: "ignore" })

      // Stage file with hardcoded OpenAI/OpenRouter secret -> MUST BLOCK
      fs.mkdirSync(path.join(dir, "src"), { recursive: true })
      const fakeOpenRouter = ["sk-or-v1-", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("")
      fs.writeFileSync(path.join(dir, "src", "api.ts"), `export const KEY = "${fakeOpenRouter}"\n`, "utf8")
      execFileSync("git", ["add", "src/api.ts"], { cwd: dir })

      const blocked = prepareCommit(dir)
      expect(blocked.ok).toBe(false)
      expect(blocked.blocked).toBe(true)
      expect(blocked.blockingFindings.length).toBeGreaterThan(0)
      expect(loadFindings(dir).some((f) => f.ruleId === "SECRET_OPENROUTER_KEY")).toBe(true)

      // /review picks up diff + local /scan findings
      const review = prepareReview(dir)
      expect(review.ok).toBe(true)
      expect(review.localFindings.length).toBeGreaterThan(0)
      expect(review.prompt).toContain("```diff")

      // Fix secret -> /commit succeeds with Conventional Commit message
      fs.writeFileSync(path.join(dir, "src", "api.ts"), `export const KEY = process.env.OPENROUTER_API_KEY ?? ""\n`, "utf8")
      execFileSync("git", ["add", "src/api.ts"], { cwd: dir })

      const clean = prepareCommit(dir, "load api key from env")
      expect(clean.ok).toBe(true)
      expect(clean.blocked).toBe(false)
      expect(clean.suggestedMessage).toBe("feat: load api key from env")

      const committed = executeGitCommit(dir, clean.suggestedMessage)
      expect(committed.ok).toBe(true)

      const generatedDocs = generateConventionalCommitMessage(["docs/guide.md"], "")
      expect(generatedDocs).toBe("docs(docs): update guide.md")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("loads .mitsu/commands/*.md and global commands/*.md with {{diff}}, {{branch}}, {{args}} interpolation", () => {
    const dir = makeTempDir("mitsu-macros-proj-")
    const cfgDir = makeTempDir("mitsu-macros-global-")
    try {
      initGitRepo(dir)
      fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 1\n", "utf8")
      execFileSync("git", ["add", "a.ts"], { cwd: dir })
      execFileSync("git", ["commit", "-m", "chore: init"], { cwd: dir, stdio: "ignore" })
      fs.writeFileSync(path.join(dir, "a.ts"), "export const a = 2\n", "utf8")

      fs.mkdirSync(path.join(cfgDir, "commands"), { recursive: true })
      fs.mkdirSync(path.join(dir, ".mitsu", "commands"), { recursive: true })

      fs.writeFileSync(
        path.join(cfgDir, "commands", "deploy-check.md"),
        "---\ndescription: Global deploy check\n---\nGlobal branch={{branch}}\n",
        "utf8",
      )
      fs.writeFileSync(
        path.join(cfgDir, "commands", "global-only.md"),
        "# Global helper\nArgs: {{args}}\n",
        "utf8",
      )
      fs.writeFileSync(
        path.join(dir, ".mitsu", "commands", "deploy-check.md"),
        "---\ntitle: Project Deploy Check\ndescription: Verify release readiness\n---\nBranch: {{branch}}\nArgs: {{args}}\nDiff:\n{{diff}}\n",
        "utf8",
      )

      const macros = loadSlashMacros(dir, cfgDir)
      expect(macros.map((m) => m.name)).toEqual(["deploy-check", "global-only"])

      const deploy = macros.find((m) => m.name === "deploy-check")!
      expect(deploy.scope).toBe("project") // project overrides global
      expect(deploy.title).toBe("Project Deploy Check")
      expect(deploy.description).toBe("Verify release readiness")

      const rendered = renderMacroTemplate(deploy.template, { workspaceRoot: dir, args: "--strict" })
      expect(rendered).toContain("Branch: main")
      expect(rendered).toContain("Args: --strict")
      expect(rendered).toContain("export const a = 2")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(cfgDir, { recursive: true, force: true })
    }
  })
})
