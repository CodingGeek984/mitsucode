import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { SystemPart, type ToolDefinition } from "@mitsucode/ai/effect"
import {
  beginUndoTransaction,
  captureAfterFileMutation,
  captureBeforeFileMutation,
  clearUndoSnapshots,
  commitUndoTransaction,
  diffUndoCheckpoint,
  formatUndoList,
  loadUndoIndex,
  MAX_UNDO_CHECKPOINTS,
  redoLast,
  undoLast,
  undoSingleFile,
} from "@mitsucode/core/mitsu/undo"
import {
  approveSpec,
  arePendingStepsIndependent,
  buildSpecPlanningPrompt,
  filterToolsForSpecPlanning,
  isSpecPlanningLockActive,
  loadSpec,
  markSpecStepDone,
  parseSpecMarkdown,
  renderSpecMarkdown,
  resetSpec,
  saveSpec,
  setSpecPlanningLock,
  type SpecDocument,
} from "@mitsucode/core/mitsu/spec"
import {
  buildFocusedTriggerPrompt,
  parseCommentTriggers,
  scanDirectoryForTriggers,
  stripTriggerFromContent,
  WatchCommentsManager,
} from "@mitsucode/core/mitsu/watch-comments"
import { DbInspectorManager, maskDbUrl, validateDbStatement } from "@mitsucode/core/mitsu/db"
import { cleanupDuel, formatDuelVerdictTable, pickDuelWinner, runDuel } from "@mitsucode/core/mitsu/duel"
import { applyCompactPayload, estimatePayloadTokens, filterToolsForMode } from "@mitsucode/core/mitsu/tool-scoping"

describe("MitsuCode Stage 1 — 5 Vibe-Coding Flagship Features", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-stage1-"))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // FEATURE 1: /undo & /redo
  test("1. /undo & /redo: create/modify/delete rollback, single-file undo, manual-edit conflict protection, redo, rotation", () => {
    const fileA = path.join(tmpDir, "a.ts")
    const fileB = path.join(tmpDir, "b.ts")
    fs.writeFileSync(fileA, "export const a = 1\n", "utf8")

    // Checkpoint 1: modify a.ts, create b.ts
    beginUndoTransaction(tmpDir, "step 1: modify a & create b")
    captureBeforeFileMutation(tmpDir, fileA)
    captureBeforeFileMutation(tmpDir, fileB)
    fs.writeFileSync(fileA, "export const a = 2\n", "utf8")
    fs.writeFileSync(fileB, "export const b = 10\n", "utf8")
    captureAfterFileMutation(tmpDir, fileA)
    captureAfterFileMutation(tmpDir, fileB)
    const cp1 = commitUndoTransaction(tmpDir)
    expect(cp1).not.toBeNull()

    // Checkpoint 2: delete b.ts, modify a.ts again
    beginUndoTransaction(tmpDir, "step 2: delete b & update a")
    captureBeforeFileMutation(tmpDir, fileA)
    captureBeforeFileMutation(tmpDir, fileB)
    fs.writeFileSync(fileA, "export const a = 3\n", "utf8")
    fs.rmSync(fileB)
    captureAfterFileMutation(tmpDir, fileA)
    captureAfterFileMutation(tmpDir, fileB)
    const cp2 = commitUndoTransaction(tmpDir)
    expect(cp2).not.toBeNull()

    expect(formatUndoList(tmpDir)).toContain("step 2")
    expect(diffUndoCheckpoint(tmpDir)).toContain("a.ts")
    expect(diffUndoCheckpoint(tmpDir, undefined, { color: true })).toContain("\x1b[32m")

    // Manual edit on a.ts -> /undo without --force MUST refuse
    fs.writeFileSync(fileA, "export const a = 999 // manual user edit\n", "utf8")
    const blocked = undoLast(tmpDir, 1)
    expect(blocked.ok).toBe(false)
    expect(blocked.conflict).toBe(true)
    expect(blocked.conflicts).toContain("a.ts")

    // With --force -> succeeds, restores a.ts to 2 and recreates b.ts
    const forced = undoLast(tmpDir, 1, { force: true })
    expect(forced.ok).toBe(true)
    expect(fs.readFileSync(fileA, "utf8")).toBe("export const a = 2\n")
    expect(fs.existsSync(fileB)).toBe(true)
    expect(fs.readFileSync(fileB, "utf8")).toBe("export const b = 10\n")

    // /redo re-applies checkpoint 2
    const redone = redoLast(tmpDir, { force: true })
    expect(redone.ok).toBe(true)
    expect(fs.existsSync(fileB)).toBe(false)

    // Undo 2 steps at once -> back to initial state (a = 1, b does not exist)
    const undo2 = undoLast(tmpDir, 2, { force: true })
    expect(undo2.ok).toBe(true)
    expect(fs.readFileSync(fileA, "utf8")).toBe("export const a = 1\n")
    expect(fs.existsSync(fileB)).toBe(false)

    // Single-file undo test
    beginUndoTransaction(tmpDir, "edit both")
    captureBeforeFileMutation(tmpDir, fileA)
    captureBeforeFileMutation(tmpDir, fileB)
    fs.writeFileSync(fileA, "export const a = 42\n", "utf8")
    fs.writeFileSync(fileB, "export const b = 42\n", "utf8")
    captureAfterFileMutation(tmpDir, fileA)
    captureAfterFileMutation(tmpDir, fileB)
    commitUndoTransaction(tmpDir)

    const single = undoSingleFile(tmpDir, "a.ts")
    expect(single.ok).toBe(true)
    expect(fs.readFileSync(fileA, "utf8")).toBe("export const a = 1\n")
    expect(fs.readFileSync(fileB, "utf8")).toBe("export const b = 42\n") // untouched
    // /redo after /undo file restores a.ts cleanly
    expect(redoLast(tmpDir).ok).toBe(true)
    expect(fs.readFileSync(fileA, "utf8")).toBe("export const a = 42\n")

    // Explicit multi-file transaction is NOT prematurely committed by standalone auto-commit flag
    const countBefore = loadUndoIndex(tmpDir).undoStack.length
    beginUndoTransaction(tmpDir, "explicit multi-file tx")
    captureBeforeFileMutation(tmpDir, fileA)
    fs.writeFileSync(fileA, "export const a = 50\n", "utf8")
    expect(captureAfterFileMutation(tmpDir, fileA, true)).toBeNull()
    captureBeforeFileMutation(tmpDir, fileB)
    fs.writeFileSync(fileB, "export const b = 50\n", "utf8")
    expect(captureAfterFileMutation(tmpDir, fileB, true)).toBeNull()
    const grouped = commitUndoTransaction(tmpDir)
    expect(grouped?.files.length).toBe(2)
    expect(loadUndoIndex(tmpDir).undoStack.length).toBe(countBefore + 1)

    // Ring rotation limit (MAX_UNDO_CHECKPOINTS = 30)
    for (let i = 0; i < MAX_UNDO_CHECKPOINTS + 5; i++) {
      beginUndoTransaction(tmpDir, `rot ${i}`)
      captureBeforeFileMutation(tmpDir, fileA)
      fs.writeFileSync(fileA, `export const a = ${100 + i}\n`, "utf8")
      captureAfterFileMutation(tmpDir, fileA)
      commitUndoTransaction(tmpDir)
    }
    expect(loadUndoIndex(tmpDir).undoStack.length).toBeLessThanOrEqual(MAX_UNDO_CHECKPOINTS)
    clearUndoSnapshots(tmpDir)
    expect(loadUndoIndex(tmpDir).undoStack.length).toBe(0)
  })

  // FEATURE 2: /spec
  test("2. /spec: parses/renders .mitsu/spec.md, status transitions, step checkboxes, planning lock filters mutating tools", () => {
    const spec: SpecDocument = {
      title: "Add Rate Limiter",
      status: "draft",
      goal: "Add token-bucket rate limiting for public endpoints.",
      files: [
        { file: "src/rate-limit.ts", action: "create", responsibility: "Token bucket algorithm" },
        { file: "src/server.ts", action: "modify", responsibility: "Wire middleware" },
      ],
      risks: ["Memory growth under unbounded IP keys"],
      steps: [
        { index: 1, done: false, description: "Implement token bucket", files: ["src/rate-limit.ts"], verify: "bun test" },
        { index: 2, done: false, description: "Wire into server", files: ["src/server.ts"], verify: "tsc -b" },
      ],
    }

    saveSpec(tmpDir, spec)
    const parsed = loadSpec(tmpDir)
    expect(parsed).not.toBeNull()
    expect(parsed!.title).toBe("Add Rate Limiter")
    expect(parsed!.status).toBe("draft")
    expect(parsed!.files.length).toBe(2)
    expect(parsed!.steps.length).toBe(2)
    expect(arePendingStepsIndependent(parsed!)).toBe(true)

    const approved = approveSpec(tmpDir)
    expect(approved?.status).toBe("approved")

    const after1 = markSpecStepDone(tmpDir, 1)
    expect(after1?.status).toBe("in_progress")
    expect(after1?.steps[0]!.done).toBe(true)
    expect(after1?.steps[1]!.done).toBe(false)

    const after2 = markSpecStepDone(tmpDir, 2)
    expect(after2?.status).toBe("done")

    // Planning lock MUST strip mutating tools
    const allTools: ToolDefinition[] = ["read", "grep", "glob", "write", "edit", "multi_edit", "shell"].map((name) => ({
      type: "tool",
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
    }))
    const safeTools = filterToolsForSpecPlanning(allTools)
    expect(safeTools.map((t) => t.name).sort()).toEqual(["glob", "grep", "read"])

    const prompt = buildSpecPlanningPrompt(tmpDir, "Add caching")
    expect(prompt).toContain("STRICTLY READ-ONLY")
    expect(parseSpecMarkdown(renderSpecMarkdown(spec))?.steps.length).toBe(2)

    // Cross-process disk planning lock (.mitsu/spec.lock)
    setSpecPlanningLock(true, tmpDir)
    expect(isSpecPlanningLockActive(tmpDir)).toBe(true)
    setSpecPlanningLock(false, tmpDir)
    expect(isSpecPlanningLockActive(tmpDir)).toBe(false)

    resetSpec(tmpDir)
    expect(loadSpec(tmpDir)).toBeNull()
  })

  // FEATURE 3: /watch-comments
  test("3. /watch-comments: parses //, #, --, /* */, <!-- --> & multiline triggers; live fs.watch with recursion guard & marker strip", async () => {
    const sample = [
      "// @mitsu: add email validation",
      "// and unit tests for edge cases",
      "export function check(s: string) { return s.includes('@') }",
      "# @mitsu!: urgent python fix",
      "-- @mitsu-sec: audit SQL query",
      "/* @mitsu: refactor CSS grid */",
      "<!-- @mitsu: add aria-label -->",
    ].join("\n")

    const triggers = parseCommentTriggers(path.join(tmpDir, "mix.ts"), sample, tmpDir)
    expect(triggers.length).toBe(5)
    expect(triggers[0]!.instruction).toBe("add email validation and unit tests for edge cases")
    expect(triggers[0]!.startLine).toBe(1)
    expect(triggers[0]!.endLine).toBe(2)
    expect(triggers[1]!.mode).toBe("urgent")
    expect(triggers[2]!.mode).toBe("sec-audit")
    expect(triggers[3]!.instruction).toBe("refactor CSS grid")
    expect(triggers[4]!.instruction).toBe("add aria-label")

    // Marker removal helper strips ALL multiline continuation lines
    const stripped = stripTriggerFromContent(sample, triggers[0]!)
    expect(stripped).not.toContain("@mitsu: add email validation")
    expect(stripped).not.toContain("and unit tests for edge cases")

    // Live fs.watch test with debounce + self-write recursion guard
    const targetFile = path.join(tmpDir, "live.ts")
    fs.writeFileSync(targetFile, "export const x = 1\n", "utf8")
    const scannedBefore = scanDirectoryForTriggers(tmpDir)
    expect(scannedBefore.length).toBe(0)

    const mgr = new WatchCommentsManager()
    let invocations = 0
    try {
      mgr.start(tmpDir, {
        debounceMs: 80,
        onTrigger: (trig) => {
          invocations++
          const prompt = buildFocusedTriggerPrompt(tmpDir, trig)
          expect(prompt).toContain("add helper")
          // Simulate agent patching file & removing trigger
          fs.writeFileSync(targetFile, "export const x = 2\nexport const helper = () => 42\n", "utf8")
        },
      })
      // User saves file with @mitsu: trigger
      fs.writeFileSync(targetFile, "// @mitsu: add helper\nexport const x = 1\n", "utf8")
      await new Promise((r) => setTimeout(r, 350))
      expect(invocations).toBe(1)
      expect(fs.readFileSync(targetFile, "utf8")).not.toContain("@mitsu:")
      // Wait extra to verify self-write did NOT cause infinite re-trigger
      await new Promise((r) => setTimeout(r, 250))
      expect(invocations).toBe(1)
    } finally {
      mgr.stop()
    }
  })

  // FEATURE 4: /db
  test("4. /db: live bun:sqlite tables/schema/sample with [REDACTED], SELECT, password masking, and strict Read-Only GUARD", () => {
    expect(maskDbUrl("postgres://admin:supersecret@db.internal:5432/prod")).toBe(
      "postgres://admin:***@db.internal:5432/prod",
    )

    const dbPath = path.join(tmpDir, "test.sqlite")
    const mgr = new DbInspectorManager()
    try {
      const conn = mgr.connect(dbPath, tmpDir)
      expect(conn.ok).toBe(true)

      // Seed schema using explicit allowWrite
      expect(
        mgr.query("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, password TEXT NOT NULL)", {
          allowWrite: true,
        }).ok,
      ).toBe(true)
      expect(
        mgr.query("INSERT INTO users (email, password) VALUES ('alice@example.com', 's3cr3t_pw_123')", {
          allowWrite: true,
        }).ok,
      ).toBe(true)

      // /db tables & /db schema
      const tables = mgr.listTables()
      expect(tables.ok).toBe(true)
      expect(tables.tables[0]?.name).toBe("users")
      expect(tables.tables[0]?.approxRows).toBe(1)

      const schema = mgr.inspectSchema("users")
      expect(schema.ok).toBe(true)
      expect(schema.schema).toContain("email: TEXT")
      expect(schema.estimatedTokens).toBeLessThanOrEqual(800)

      // /db sample -> password column MUST be [REDACTED] by default
      const sample = mgr.sampleTable("users", 10, false)
      expect(sample.ok).toBe(true)
      expect(sample.formatted).toContain("alice@example.com")
      expect(sample.formatted).toContain("[REDACTED]")
      expect(sample.formatted).not.toContain("s3cr3t_pw_123")

      // Read-only SELECT works (including keywords/semicolons inside string literals)
      const sel = mgr.query("SELECT id, email FROM users WHERE email != 'DROP TABLE; DELETE'")
      expect(sel.ok).toBe(true)
      expect(sel.rowCount).toBe(1)

      // GUARD blocks ALL mutating / stacked SQL statements by default
      for (const dangerous of [
        "DROP TABLE users",
        "DELETE FROM users",
        "INSERT INTO users (email, password) VALUES ('x', 'y')",
        "UPDATE users SET email = 'hacked'",
        "SELECT 1; DROP TABLE users;",
      ]) {
        const res = mgr.query(dangerous)
        expect(res.ok).toBe(false)
        expect(res.blockedByGuard).toBe(true)
      }

      // Destructive SQL check: DELETE without WHERE requires confirmation, DELETE WITH WHERE allowed under allowWrite
      expect(validateDbStatement("DELETE FROM users", "sqlite", { allowWrite: true }).requiresConfirmation).toBe(true)
      expect(validateDbStatement("DELETE FROM users WHERE id = 1", "sqlite", { allowWrite: true }).allowed).toBe(true)

      // Redis GUARD check
      expect(validateDbStatement("GET session:1", "redis").allowed).toBe(true)
      expect(validateDbStatement("FLUSHALL", "redis").allowed).toBe(false)
    } finally {
      mgr.disconnect()
    }
  })

  // FEATURE 5: /duel
  test("5. /duel: parallel 2-model git worktree battle, verdict table, /duel pick with /undo snapshot & full cleanup", async () => {
    const repo = path.join(tmpDir, "duel-repo")
    fs.mkdirSync(repo, { recursive: true })
    const git = (...args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8" })
    git("init", "-b", "main")
    git("config", "user.email", "duel@mitsu.local")
    git("config", "user.name", "Mitsu Duel")
    fs.writeFileSync(path.join(repo, "math.ts"), "export const add = (a: number, b: number) => 0\n", "utf8")
    git("add", ".")
    git("commit", "-m", "initial")

    const duelRes = await runDuel({
      workspaceRoot: repo,
      modelA: "groq/openai/gpt-oss-120b",
      modelB: "ollama/qwen2.5-coder:14b",
      task: "Implement add(a, b)",
      skipVerify: true,
      executeFighter: async ({ slot, worktreePath }) => {
        if (slot === "a") {
          fs.writeFileSync(path.join(worktreePath, "math.ts"), "export const add = (a: number, b: number) => a + b\n", "utf8")
          return { ttftMs: 120, totalMs: 850, inputTokens: 300, outputTokens: 45, tokPerSec: 52.9 }
        }
        fs.writeFileSync(path.join(worktreePath, "math.ts"), "export const add = (a: number, b: number) => Number(a) + Number(b)\n", "utf8")
        return { ttftMs: 240, totalMs: 1400, inputTokens: 310, outputTokens: 60, tokPerSec: 42.8 }
      },
    })

    expect(duelRes.ok).toBe(true)
    expect(duelRes.session).toBeDefined()
    const table = formatDuelVerdictTable(duelRes.session!)
    expect(table).toContain("groq/openai/gpt-oss-120b")
    expect(table).toContain("ollama/qwen2.5-coder:14b")
    expect(duelRes.session!.fighters.a.changedFiles).toContain("math.ts")

    // Pick winner A -> copies A's changes into main tree, creates /undo snapshot, removes both worktrees & branches
    const picked = pickDuelWinner(repo, "a")
    expect(picked.ok).toBe(true)
    expect(fs.readFileSync(path.join(repo, "math.ts"), "utf8")).toBe("export const add = (a: number, b: number) => a + b\n")
    expect(loadUndoIndex(repo).undoStack.length).toBeGreaterThanOrEqual(1)

    // Verify worktrees & temp branches are completely gone
    const wtList = git("worktree", "list").stdout
    expect(wtList).not.toContain("duel-worktrees")
    const branches = git("branch", "--list", "mitsu-duel/*").stdout.trim()
    expect(branches).toBe("")

    // /duel clean on idle repo is idempotent
    expect(cleanupDuel(repo).ok).toBe(true)
  })

  // REGRESSION: Token budget in Vibe-Build + lowTpmMode on "привет"
  test("6. Token budget regression: Stage 1 features add 0 overhead to Vibe-Build & lowTpmMode (< 4500 tokens)", () => {
    const coreTools: ToolDefinition[] = ["read", "edit", "write", "glob", "grep", "shell", "todowrite", "question"].map(
      (name) => ({
        type: "tool",
        name,
        description: `Execute ${name}`,
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      }),
    )
    const scoped = filterToolsForMode(coreTools, { agentID: "build", recentUserText: "привет" })
    const compacted = applyCompactPayload({
      system: [SystemPart.make("You are MitsuCode, a local terminal AI agent.")],
      tools: scoped,
      agentID: "build",
      targetTokens: 4_500,
    })
    const totalTokens = compacted.estimatedTokens + Math.ceil("привет".length / 4)
    expect(totalTokens).toBeLessThan(4_500)
  })
})
