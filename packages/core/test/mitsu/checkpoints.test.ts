import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  checkpointsDir,
  computeCheckpointFileDiff,
  createManualCheckpoint,
  deleteCheckpoint,
  loadCheckpoints,
  MAX_CHECKPOINTS,
  recordFileBeforeMutation,
  restoreCheckpoint,
} from "../../src/mitsu/checkpoints.js"

describe("mitsu/checkpoints (no .git required)", () => {
  test("groups turn edits into one checkpoint, rolls back modified + created files, and creates Pre-Rollback Backup", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-cp-test-"))
    try {
      // Confirm no .git exists
      expect(fs.existsSync(path.join(tmp, ".git"))).toBe(false)

      const existingFile = path.join(tmp, "src", "app.ts")
      const newFile = path.join(tmp, "src", "created.ts")
      fs.mkdirSync(path.dirname(existingFile), { recursive: true })
      fs.writeFileSync(existingFile, "export const version = 1\n", "utf8")

      // Capture pre-mutation states in the same turn
      const cp1 = recordFileBeforeMutation(tmp, existingFile, {
        turnKey: "sess-1:msg-1",
        mode: "Vibe-Build",
        promptSummary: "Update app and add created.ts",
      })
      fs.writeFileSync(existingFile, "export const version = 2\n", "utf8")

      const cp2 = recordFileBeforeMutation(tmp, newFile, {
        turnKey: "sess-1:msg-1",
        mode: "Vibe-Build",
        promptSummary: "Update app and add created.ts",
      })
      fs.writeFileSync(newFile, "export const fresh = true\n", "utf8")

      expect(cp1).toBeDefined()
      expect(cp2?.id).toBe(cp1!.id)

      const list = loadCheckpoints(tmp)
      expect(list.length).toBe(1)
      expect(list[0]!.files.length).toBe(2)
      expect(list[0]!.files[0]!.existedBefore).toBe(true)
      expect(list[0]!.files[1]!.existedBefore).toBe(false)

      // Diff preview shows modified lines
      const diff = computeCheckpointFileDiff(tmp, list[0]!.id, list[0]!.files[0]!)
      expect(diff.some((line) => line.includes("version = 1"))).toBe(true)
      expect(diff.some((line) => line.includes("version = 2"))).toBe(true)

      // Rollback!
      const result = restoreCheckpoint(tmp, list[0]!.id)
      expect(result.restoredFiles).toEqual(["src/app.ts"])
      expect(result.deletedFiles).toEqual(["src/created.ts"])
      expect(fs.readFileSync(existingFile, "utf8")).toBe("export const version = 1\n")
      expect(fs.existsSync(newFile)).toBe(false)

      // Pre-Rollback Backup checkpoint exists and can undo the rollback
      expect(result.backup.promptSummary).toContain("[Pre-Rollback Backup]")
      const afterList = loadCheckpoints(tmp)
      expect(afterList.length).toBe(2)

      // Undo rollback using the backup checkpoint
      restoreCheckpoint(tmp, result.backup.id)
      expect(fs.readFileSync(existingFile, "utf8")).toBe("export const version = 2\n")
      expect(fs.readFileSync(newFile, "utf8")).toBe("export const fresh = true\n")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("enforces rotation limit of 25 checkpoints and deletes oldest snapshot folders", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-cp-rotate-"))
    try {
      const target = path.join(tmp, "file.txt")
      fs.writeFileSync(target, "init\n", "utf8")

      const createdIds: string[] = []
      for (let i = 0; i < MAX_CHECKPOINTS + 3; i++) {
        const cp = createManualCheckpoint(tmp, `Checkpoint #${i}`, { files: [target] })
        createdIds.push(cp.id)
      }

      const list = loadCheckpoints(tmp)
      expect(list.length).toBe(MAX_CHECKPOINTS)

      // Verify snapshot directories on disk were pruned
      const dirs = fs
        .readdirSync(checkpointsDir(tmp), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
      expect(dirs.length).toBe(MAX_CHECKPOINTS)

      // Delete one checkpoint explicitly
      const remaining = deleteCheckpoint(tmp, list[0]!.id)
      expect(remaining.length).toBe(MAX_CHECKPOINTS - 1)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  test("restores the oldest checkpoint safely even when at maxCheckpoints capacity", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-cp-oldest-"))
    try {
      const target = path.join(tmp, "app.ts")
      fs.writeFileSync(target, "v0\n", "utf8")
      const oldest = createManualCheckpoint(tmp, "oldest", { files: [target], maxCheckpoints: 3 })

      fs.writeFileSync(target, "v1\n", "utf8")
      createManualCheckpoint(tmp, "cp1", { files: [target], maxCheckpoints: 3 })

      fs.writeFileSync(target, "v2\n", "utf8")
      createManualCheckpoint(tmp, "cp2", { files: [target], maxCheckpoints: 3 })

      fs.writeFileSync(target, "v3-current\n", "utf8")
      const res = restoreCheckpoint(tmp, oldest.id, { maxCheckpoints: 3 })
      expect(res.restoredFiles).toEqual(["app.ts"])
      expect(fs.readFileSync(target, "utf8")).toBe("v0\n")
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
