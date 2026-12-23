import { describe, expect, test } from "bun:test"
import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import {
  cleanSwarmWorktrees,
  createSwarmWorktrees,
  evaluateSwarmWorker,
  formatSwarmStatusTable,
  getSwarmDiff,
  isGitRepository,
  mergeSwarmWorktree,
} from "../../src/mitsu/swarm.js"

function makeTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-swarm-"))
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.email", "test@mitsucode.local"], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["config", "user.name", "MitsuTest"], { cwd: dir, stdio: "ignore" })
  fs.writeFileSync(path.join(dir, "README.md"), "# Test Repo\n")
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" })
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" })
  return dir
}

describe("Block 2: /swarm parallel git worktree orchestration", () => {
  test("returns helpful hint when directory is not a git repository", () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-nongit-"))
    const res = isGitRepository(nonGit)
    expect(res.ok).toBe(false)
    expect(res.hint).toContain("git init")
    fs.rmSync(nonGit, { recursive: true, force: true })
  })

  test("creates isolated worktrees, excludes .mitsu/worktrees/ from git status, evaluates, merges, and cleans", async () => {
    const repo = makeTempGitRepo()
    try {
      const session = createSwarmWorktrees(repo, "implement auth endpoint", { mode: "race", runId: "t1" })
      expect(session.workers.length).toBe(2)
      expect(session.workers[0]!.id).toBe("race-a-t1")
      expect(session.workers[1]!.id).toBe("race-b-t1")

      // Verify .mitsu/worktrees/ does not pollute git status
      const statusOut = execFileSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).trim()
      expect(statusOut).toBe("")

      // Simulate worker 0 making a clean change
      const worker0 = session.workers[0]!
      fs.writeFileSync(path.join(worker0.worktreePath, "auth.ts"), "export const authOk = true\n")

      await evaluateSwarmWorker(worker0, { skipVerify: true })
      expect(worker0.changedFiles).toContain("auth.ts")
      expect(worker0.scanFindings).toBe(0)
      expect(worker0.status).toBe("verified")

      const table = formatSwarmStatusTable(session)
      expect(table).toContain("race-a-t1")
      expect(table).toContain("clean (0)")

      const diff = getSwarmDiff(repo, worker0.id)
      expect(diff).toBeDefined()

      // Merge worker 0 into main
      const mergeRes = mergeSwarmWorktree(repo, worker0.id)
      expect(mergeRes.ok).toBe(true)
      expect(mergeRes.message).toContain("/swarm clean")
      expect(fs.existsSync(path.join(repo, "auth.ts"))).toBe(true)

      // Clean all worktrees & temporary branches
      const cleanRes = cleanSwarmWorktrees(repo)
      expect(cleanRes.removed).toBe(2)
      expect(fs.existsSync(path.join(repo, ".mitsu", "worktrees"))).toBe(false)
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })

  test("supports split mode with up to 3 parallel worktrees", () => {
    const repo = makeTempGitRepo()
    try {
      const session = createSwarmWorktrees(repo, "api; ui; tests; extra-ignored", { mode: "split", runId: "s1" })
      expect(session.workers.length).toBe(3)
      const cleanRes = cleanSwarmWorktrees(repo)
      expect(cleanRes.removed).toBe(3)
    } finally {
      fs.rmSync(repo, { recursive: true, force: true })
    }
  })
})
