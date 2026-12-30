import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseChecksums } from "../../../../scripts/generate-packages.ts"

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..")
const SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "generate-packages.ts")

const FAKE_HASHES = {
  linuxX64: "1111111111111111111111111111111111111111111111111111111111111111",
  linuxArm64: "2222222222222222222222222222222222222222222222222222222222222222",
  darwinX64: "3333333333333333333333333333333333333333333333333333333333333333",
  darwinArm64: "4444444444444444444444444444444444444444444444444444444444444444",
  windowsX64: "5555555555555555555555555555555555555555555555555555555555555555",
} as const

describe("scripts/generate-packages.ts", () => {
  test("generates valid Scoop, Homebrew, PKGBUILD, and .SRCINFO manifests from checksums.txt", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-pkgs-"))
    try {
      const checksumsPath = path.join(tmpDir, "checksums.txt")
      const outDir = path.join(tmpDir, "out")
      fs.writeFileSync(
        checksumsPath,
        [
          `${FAKE_HASHES.linuxX64}  mitsucode-linux-x64.tar.gz`,
          `${FAKE_HASHES.linuxArm64}  mitsucode-linux-arm64.tar.gz`,
          `${FAKE_HASHES.darwinX64}  mitsucode-darwin-x64.tar.gz`,
          `${FAKE_HASHES.darwinArm64}  mitsucode-darwin-arm64.tar.gz`,
          `${FAKE_HASHES.windowsX64}  *mitsucode-windows-x64.zip`,
          "",
        ].join("\n"),
        "utf8",
      )

      const run = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--version",
          "v1.1.0",
          "--repo",
          "CodingGeek984/mitsucode",
          "--checksums",
          checksumsPath,
          "--out",
          outDir,
        ],
        { encoding: "utf8" },
      )
      expect(run.status).toBe(0)

      // 1. Scoop manifest (mitsucode.json)
      const scoopRaw = fs.readFileSync(path.join(outDir, "mitsucode.json"), "utf8")
      const scoop = JSON.parse(scoopRaw) as {
        version: string
        description: string
        homepage: string
        license: string
        architecture: { "64bit": { url: string; hash: string } }
        bin: string
        checkver: { github: string }
        autoupdate: { architecture: { "64bit": { url: string } }; hash: { url: string } }
      }
      expect(scoop.version).toBe("1.1.0")
      expect(scoop.license).toBe("MIT")
      expect(scoop.homepage).toBe("https://github.com/CodingGeek984/mitsucode")
      expect(scoop.bin).toBe("mitsucode.exe")
      expect(scoop.architecture["64bit"].url).toBe(
        "https://github.com/CodingGeek984/mitsucode/releases/download/v1.1.0/mitsucode-windows-x64.zip",
      )
      expect(scoop.architecture["64bit"].hash).toBe(FAKE_HASHES.windowsX64)
      expect(scoop.checkver.github).toBe("https://github.com/CodingGeek984/mitsucode")
      expect(scoop.autoupdate.architecture["64bit"].url).toContain("v$version/mitsucode-windows-x64.zip")
      expect(scoop.autoupdate.hash.url).toBe("$baseurl/checksums.txt")

      // 2. Homebrew formula (mitsucode.rb)
      const formula = fs.readFileSync(path.join(outDir, "mitsucode.rb"), "utf8")
      expect(formula).toContain("class Mitsucode < Formula")
      expect(formula).toContain('version "1.1.0"')
      expect(formula).toContain("on_macos do")
      expect(formula).toContain("on_linux do")
      expect(formula).toContain("on_arm do")
      expect(formula).toContain("on_intel do")
      expect(formula).toContain(`mitsucode-darwin-arm64.tar.gz"`)
      expect(formula).toContain(`sha256 "${FAKE_HASHES.darwinArm64}"`)
      expect(formula).toContain(`mitsucode-darwin-x64.tar.gz"`)
      expect(formula).toContain(`sha256 "${FAKE_HASHES.darwinX64}"`)
      expect(formula).toContain(`mitsucode-linux-arm64.tar.gz"`)
      expect(formula).toContain(`sha256 "${FAKE_HASHES.linuxArm64}"`)
      expect(formula).toContain(`mitsucode-linux-x64.tar.gz"`)
      expect(formula).toContain(`sha256 "${FAKE_HASHES.linuxX64}"`)
      expect(formula).toContain('bin.install "mitsucode"')
      expect(formula).toContain('assert_match version.to_s, shell_output("#{bin}/mitsucode --version")')

      // 3. Arch Linux PKGBUILD & .SRCINFO
      const pkgbuild = fs.readFileSync(path.join(outDir, "PKGBUILD"), "utf8")
      expect(pkgbuild).toContain("pkgname=mitsucode-bin")
      expect(pkgbuild).toContain("pkgver=1.1.0")
      expect(pkgbuild).toContain("pkgrel=1")
      expect(pkgbuild).toContain("arch=('x86_64' 'aarch64')")
      expect(pkgbuild).toContain("provides=('mitsucode')")
      expect(pkgbuild).toContain("conflicts=('mitsucode')")
      expect(pkgbuild).toContain(`sha256sums_x86_64=('${FAKE_HASHES.linuxX64}')`)
      expect(pkgbuild).toContain(`sha256sums_aarch64=('${FAKE_HASHES.linuxArm64}')`)
      expect(pkgbuild).toContain('install -Dm755 "${srcdir}/mitsucode" "${pkgdir}/usr/bin/mitsucode"')
      expect(pkgbuild).toContain('install -Dm644 "${srcdir}/LICENSE-${pkgver}" "${pkgdir}/usr/share/licenses/${pkgname}/LICENSE"')

      const srcinfo = fs.readFileSync(path.join(outDir, ".SRCINFO"), "utf8")
      expect(srcinfo).toContain("pkgbase = mitsucode-bin")
      expect(srcinfo).toContain("\tpkgver = 1.1.0")
      expect(srcinfo).toContain("\tpkgrel = 1")
      expect(srcinfo).toContain("\tarch = x86_64")
      expect(srcinfo).toContain("\tarch = aarch64")
      expect(srcinfo).toContain(`\tsha256sums_x86_64 = ${FAKE_HASHES.linuxX64}`)
      expect(srcinfo).toContain(`\tsha256sums_aarch64 = ${FAKE_HASHES.linuxArm64}`)
      expect(srcinfo).toContain("pkgname = mitsucode-bin")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("rejects incomplete checksums.txt missing any required target", () => {
    expect(() =>
      parseChecksums(`${FAKE_HASHES.linuxX64}  mitsucode-linux-x64.tar.gz\n`),
    ).toThrow(/Missing SHA-256 checksums/)
  })

  test("CLI exits non-zero with clear error when checksums.txt is missing and writes no files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-pkgs-missing-"))
    try {
      const outDir = path.join(tmpDir, "out")
      const run = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--version",
          "1.1.0",
          "--repo",
          "CodingGeek984/mitsucode",
          "--checksums",
          path.join(tmpDir, "does-not-exist.txt"),
          "--out",
          outDir,
        ],
        { encoding: "utf8" },
      )
      expect(run.status).not.toBe(0)
      expect(run.stderr).toContain("[generate-packages] Error:")
      expect(fs.existsSync(outDir)).toBe(false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("CLI exits non-zero when one of the 5 archives is missing and never writes undefined", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-pkgs-partial-"))
    try {
      const checksumsPath = path.join(tmpDir, "checksums.txt")
      const outDir = path.join(tmpDir, "out")
      fs.writeFileSync(
        checksumsPath,
        [
          `${FAKE_HASHES.linuxX64}  mitsucode-linux-x64.tar.gz`,
          `${FAKE_HASHES.linuxArm64}  mitsucode-linux-arm64.tar.gz`,
          `${FAKE_HASHES.darwinX64}  mitsucode-darwin-x64.tar.gz`,
          `${FAKE_HASHES.darwinArm64}  mitsucode-darwin-arm64.tar.gz`,
          // windows-x64 intentionally omitted
        ].join("\n"),
        "utf8",
      )
      const run = spawnSync(
        process.execPath,
        [
          SCRIPT_PATH,
          "--version",
          "1.1.0",
          "--repo",
          "CodingGeek984/mitsucode",
          "--checksums",
          checksumsPath,
          "--out",
          outDir,
        ],
        { encoding: "utf8" },
      )
      expect(run.status).not.toBe(0)
      expect(run.stderr).toContain("mitsucode-windows-x64.zip")
      expect(fs.existsSync(outDir)).toBe(false)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
