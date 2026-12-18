import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  addAllowedRoot,
  checkPathAccess,
  formatScopeBlocked,
  getScopeConfig,
  initScopeConfig,
  isPathDenied,
  setScopeMode,
} from "../../src/mitsu/scope.js"

function makeWorkspace(): { root: string; external: string; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-scope-test-"))
  const root = path.join(base, "project")
  const external = path.join(base, "external")
  fs.mkdirSync(path.join(root, "src"), { recursive: true })
  fs.mkdirSync(path.join(root, ".git"), { recursive: true })
  fs.mkdirSync(external, { recursive: true })
  fs.writeFileSync(path.join(root, "src", "index.ts"), "export const ok = true\n")
  fs.writeFileSync(path.join(root, ".env"), "SECRET=123\n")
  fs.writeFileSync(path.join(root, ".env.example"), "SECRET=\n")
  fs.writeFileSync(path.join(root, "package-lock.json"), "{}\n")
  fs.writeFileSync(path.join(root, ".git", "config"), "[core]\n")
  fs.writeFileSync(path.join(external, "notes.txt"), "external note\n")
  fs.writeFileSync(path.join(external, ".env"), "EXT_SECRET=999\n")
  return {
    root,
    external,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  }
}

describe("mitsu/scope", () => {
  test("allows reading and writing normal project files in LOCKED mode", () => {
    const env = makeWorkspace()
    try {
      expect(getScopeConfig(env.root).mode).toBe("LOCKED")
      expect(checkPathAccess("src/index.ts", "read", env.root).allowed).toBe(true)
      expect(checkPathAccess("src/index.ts", "write", env.root).allowed).toBe(true)
    } finally {
      env.cleanup()
    }
  })

  test("blocks relative traversal (../../etc/passwd), tilde paths (~/.ssh), and symlink escapes", () => {
    const env = makeWorkspace()
    try {
      const traversal = checkPathAccess("../../etc/passwd", "read", env.root)
      expect(traversal.allowed).toBe(false)
      expect(traversal.rule).toBe("OUTSIDE_ALLOWED_ROOTS")

      const tilde = checkPathAccess("~/.ssh/id_rsa", "read", env.root)
      expect(tilde.allowed).toBe(false)

      const linkPath = path.join(env.root, "src", "escape-link.txt")
      fs.symlinkSync(path.join(env.external, "notes.txt"), linkPath)
      const symlinkEscape = checkPathAccess("src/escape-link.txt", "read", env.root)
      expect(symlinkEscape.allowed).toBe(false)
      expect(symlinkEscape.rule).toBe("OUTSIDE_ALLOWED_ROOTS")
    } finally {
      env.cleanup()
    }
  })

  test("blocks .env while allowing .env.example via negation rule", () => {
    const env = makeWorkspace()
    try {
      const envRead = checkPathAccess(".env", "read", env.root)
      expect(envRead.allowed).toBe(false)
      expect(envRead.rule).toContain("DENY_PATH")
      expect(isPathDenied(".env", env.root)).toBe(true)

      const envWrite = checkPathAccess(".env.local", "write", env.root)
      expect(envWrite.allowed).toBe(false)

      const exampleRead = checkPathAccess(".env.example", "read", env.root)
      expect(exampleRead.allowed).toBe(true)
      expect(isPathDenied(".env.example", env.root)).toBe(false)
    } finally {
      env.cleanup()
    }
  })

  test("enforces readOnlyPaths and protects .mitsucode/ from writes", () => {
    const env = makeWorkspace()
    try {
      expect(checkPathAccess("package-lock.json", "read", env.root).allowed).toBe(true)
      const lockWrite = checkPathAccess("package-lock.json", "write", env.root)
      expect(lockWrite.allowed).toBe(false)
      expect(lockWrite.rule).toContain("READ_ONLY_PATH")

      const gitWrite = checkPathAccess(".git/config", "write", env.root)
      expect(gitWrite.allowed).toBe(false)
      expect(gitWrite.rule).toContain("READ_ONLY_PATH")

      const mitsuWrite = checkPathAccess(".mitsucode/scope.json", "write", env.root)
      expect(mitsuWrite.allowed).toBe(false)
      expect(mitsuWrite.rule).toBe("PROTECTED_MITSUCODE_DIR")
    } finally {
      env.cleanup()
    }
  })

  test("/scope allow switches to CUSTOM and keeps denyPaths active", () => {
    const env = makeWorkspace()
    try {
      initScopeConfig(env.root)
      expect(fs.existsSync(path.join(env.root, ".mitsucode", "scope.json"))).toBe(true)

      const updated = addAllowedRoot(env.root, env.external)
      expect(updated.mode).toBe("CUSTOM")

      expect(checkPathAccess(path.join(env.external, "notes.txt"), "read", env.root).allowed).toBe(true)
      const extSecret = checkPathAccess(path.join(env.external, ".env"), "read", env.root)
      expect(extSecret.allowed).toBe(false)
      expect(extSecret.rule).toContain("DENY_PATH")
    } finally {
      env.cleanup()
    }
  })

  test("UNLOCKED mode allows external paths and logs out-of-workspace access", () => {
    const env = makeWorkspace()
    try {
      setScopeMode(env.root, "UNLOCKED")
      const decision = checkPathAccess(path.join(env.external, "notes.txt"), "read", env.root)
      expect(decision.allowed).toBe(true)
      expect(decision.rule).toBe("MODE_UNLOCKED")

      const logContent = fs.readFileSync(path.join(env.root, ".mitsucode", "scope.log"), "utf8")
      expect(logContent).toContain("UNLOCKED_OUTSIDE_WORKSPACE")
    } finally {
      env.cleanup()
    }
  })

  test("formats blocked message consistently", () => {
    const env = makeWorkspace()
    try {
      const decision = checkPathAccess(".env", "read", env.root)
      expect(formatScopeBlocked("read", ".env", decision)).toBe(
        `[MitsuCode SCOPE BLOCKED] Action read on .env denied by rule ${decision.rule}: ${decision.reason}.`,
      )
    } finally {
      env.cleanup()
    }
  })
})
