import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import {
  RELEASE_TARGETS,
  archiveFileName,
  formatSha256Line,
  parseTargetsArg,
  resolveHostTarget,
} from "../../../../scripts/release-targets.ts"

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..")

describe("cross-platform release build & installers", () => {
  test("RELEASE_TARGETS covers all 5 primary platforms with expected archive names", () => {
    const names = RELEASE_TARGETS.map((t) => archiveFileName(t))
    expect(names).toEqual([
      "mitsucode-linux-x64.tar.gz",
      "mitsucode-linux-arm64.tar.gz",
      "mitsucode-darwin-x64.tar.gz",
      "mitsucode-darwin-arm64.tar.gz",
      "mitsucode-windows-x64.zip",
    ])
    const win = RELEASE_TARGETS.find((t) => t.id === "windows-x64")
    expect(win?.binaryName).toBe("mitsucode.exe")
  })

  test("resolveHostTarget and parseTargetsArg handle all platforms and error on unknown target", () => {
    expect(resolveHostTarget("linux", "x64").id).toBe("linux-x64")
    expect(resolveHostTarget("linux", "arm64").id).toBe("linux-arm64")
    expect(resolveHostTarget("darwin", "x64").id).toBe("darwin-x64")
    expect(resolveHostTarget("darwin", "arm64").id).toBe("darwin-arm64")
    expect(resolveHostTarget("win32", "x64").id).toBe("windows-x64")
    expect(resolveHostTarget("win32", "arm64").id).toBe("windows-x64")

    expect(parseTargetsArg("all").length).toBe(5)
    expect(parseTargetsArg("linux-x64,windows-x64").map((t) => t.id)).toEqual([
      "linux-x64",
      "windows-x64",
    ])
    expect(() => parseTargetsArg("solaris-sparc")).toThrow(/Unknown release target/)
    expect(formatSha256Line("ABCDEF", "mitsucode-linux-x64.tar.gz")).toBe(
      "abcdef  mitsucode-linux-x64.tar.gz",
    )
  })

  test("install.sh passes bash -n syntax check and includes required cross-platform guards", () => {
    const scriptPath = path.join(REPO_ROOT, "install.sh")
    expect(fs.existsSync(scriptPath)).toBe(true)

    const syntax = spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" })
    expect(syntax.status).toBe(0)

    const content = fs.readFileSync(scriptPath, "utf8")
    expect(content).toContain("set -euo pipefail")
    expect(content).toContain("sysctl.proc_translated")
    expect(content).toContain("MITSUCODE_VERSION")
    expect(content).toContain("MITSUCODE_INSTALL_DIR")
    expect(content).toContain("sha256sum")
    expect(content).toContain("shasum -a 256")
    expect(content).toContain("--uninstall")
    expect(content).toContain("mitsucode doctor")
  })

  test("install.ps1 includes TLS 1.2, SHA-256 verification, User PATH, and Windows Terminal hint", () => {
    const scriptPath = path.join(REPO_ROOT, "install.ps1")
    expect(fs.existsSync(scriptPath)).toBe(true)

    const content = fs.readFileSync(scriptPath, "utf8")
    expect(content).toContain("SecurityProtocolType]::Tls12")
    expect(content).toContain("Get-FileHash")
    expect(content).toContain("SHA256")
    expect(content).toContain("mitsucode-windows-x64.zip")
    expect(content).toContain("MitsuCode\\bin")
    expect(content).toContain('[Environment]::SetEnvironmentVariable("Path"')
    expect(content).toContain("$env:Path")
    expect(content).toContain("Windows Terminal")
    expect(content).toContain("mitsucode doctor")
  })

  test(".github/workflows/release.yml defines all 5 targets, version verification, checksums, and release publish", () => {
    const workflowPath = path.join(REPO_ROOT, ".github", "workflows", "release.yml")
    expect(fs.existsSync(workflowPath)).toBe(true)

    const content = fs.readFileSync(workflowPath, "utf8")
    expect(content).toContain('"v*"')
    expect(content).toContain("workflow_dispatch")
    for (const target of RELEASE_TARGETS) {
      expect(content).toContain(`target: ${target.id}`)
      expect(content).toContain(`archive: ${archiveFileName(target)}`)
    }
    expect(content).toContain("--version")
    expect(content).toContain("checksums.txt")
    expect(content).toContain("softprops/action-gh-release")
    expect(content).toContain("scripts/generate-packages.ts")
    expect(content).toContain("release-assets/packages/mitsucode.json")
    expect(content).toContain("release-assets/packages/mitsucode.rb")
    expect(content).toContain("release-assets/packages/PKGBUILD")
    expect(content).toContain("release-assets/packages/.SRCINFO")
    expect(content).toContain("contents: write")
    // GitHub Actions forbids `secrets.*` directly in `if:` expressions
    expect(content).not.toMatch(/^\s*if:.*secrets\./m)
  })
})
