import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MITSUCODE_VERSION } from "./doctor.js"

export const DEFAULT_GITHUB_REPO = "CodingGeek984/mitsucode"
export const UPDATE_FETCH_TIMEOUT_MS = 10_000

export type ReleaseTargetKey =
  | "linux-x64"
  | "linux-arm64"
  | "darwin-x64"
  | "darwin-arm64"
  | "windows-x64"

export interface ReleaseArtifactSpec {
  readonly target: ReleaseTargetKey
  readonly archiveName: string
  readonly binaryName: string
  readonly archiveKind: "tar.gz" | "zip"
}

export interface UpdateCheckResult {
  readonly ok: boolean
  readonly currentVersion: string
  readonly latestVersion?: string
  readonly latestTag?: string
  readonly updateAvailable: boolean
  readonly releaseUrl?: string
  readonly message: string
}

export interface UpdateApplyResult {
  readonly ok: boolean
  readonly updated: boolean
  readonly devMode?: boolean
  readonly currentVersion: string
  readonly targetVersion?: string
  readonly message: string
}

export function resolveReleaseRepo(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.MITSUCODE_REPO?.trim()
  if (override && !override.includes("<owner>")) return override
  return DEFAULT_GITHUB_REPO
}

export function parseSemver(raw: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(raw.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!
  }
  return 0
}

export function resolveReleaseArtifact(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseArtifactSpec | null {
  if (platform === "linux" && arch === "x64") {
    return { target: "linux-x64", archiveName: "mitsucode-linux-x64.tar.gz", binaryName: "mitsucode", archiveKind: "tar.gz" }
  }
  if (platform === "linux" && arch === "arm64") {
    return { target: "linux-arm64", archiveName: "mitsucode-linux-arm64.tar.gz", binaryName: "mitsucode", archiveKind: "tar.gz" }
  }
  if (platform === "darwin" && arch === "x64") {
    return { target: "darwin-x64", archiveName: "mitsucode-darwin-x64.tar.gz", binaryName: "mitsucode", archiveKind: "tar.gz" }
  }
  if (platform === "darwin" && arch === "arm64") {
    return { target: "darwin-arm64", archiveName: "mitsucode-darwin-arm64.tar.gz", binaryName: "mitsucode", archiveKind: "tar.gz" }
  }
  if (platform === "win32" && arch === "x64") {
    return { target: "windows-x64", archiveName: "mitsucode-windows-x64.zip", binaryName: "mitsucode.exe", archiveKind: "zip" }
  }
  return null
}

export function isRunningInDevSourceMode(
  execPath: string = process.execPath,
  argv: readonly string[] = process.argv,
): boolean {
  const base = path.basename(execPath).toLowerCase()
  if (base === "bun" || base === "bun.exe" || base === "node" || base === "node.exe") return true
  if (argv.some((a) => /packages[\\/]cli[\\/]src[\\/]index\.ts$/i.test(a))) return true
  return false
}

export function computeSha256Hex(bytes: Uint8Array | Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex").toLowerCase()
}

export function parseChecksumsTxt(content: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed)
    if (m) {
      map.set(path.basename(m[2]!.trim()), m[1]!.toLowerCase())
    }
  }
  return map
}

export function verifyArtifactChecksum(
  archiveName: string,
  archiveBytes: Uint8Array | Buffer,
  checksumsTxt: string,
): { readonly ok: boolean; readonly expected?: string; readonly actual: string; readonly message: string } {
  const actual = computeSha256Hex(archiveBytes)
  const checksums = parseChecksumsTxt(checksumsTxt)
  const expected = checksums.get(path.basename(archiveName))
  if (!expected) {
    return { ok: false, actual, message: `Checksum entry for ${archiveName} not found in checksums.txt.` }
  }
  if (expected !== actual) {
    return {
      ok: false,
      expected,
      actual,
      message: `SHA-256 mismatch for ${archiveName}: expected ${expected}, got ${actual}. Aborting update.`,
    }
  }
  return { ok: true, expected, actual, message: `SHA-256 verified (${actual.slice(0, 12)}...).` }
}

/**
 * Cleans up leftover `mitsucode.exe.old` on Windows startup after a previous self-update.
 */
export function cleanupWindowsOldBinary(execPath: string = process.execPath, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") return
  const oldPath = `${execPath}.old`
  try {
    if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath)
  } catch {
    // ignore if still locked
  }
}

export function replaceBinaryAtomically(input: {
  readonly targetPath: string
  readonly newBinaryPath: string
  readonly platform?: NodeJS.Platform
}): { readonly ok: boolean; readonly message: string } {
  const platform = input.platform ?? process.platform
  const target = path.resolve(input.targetPath)
  const dir = path.dirname(target)
  const backupPath = `${target}.bak`

  try {
    if (platform === "win32") {
      const oldPath = `${target}.old`
      if (fs.existsSync(oldPath)) {
        try {
          fs.unlinkSync(oldPath)
        } catch {
          // ignore
        }
      }
      if (fs.existsSync(target)) {
        fs.renameSync(target, oldPath)
      }
      fs.copyFileSync(input.newBinaryPath, target)
      return { ok: true, message: `Updated ${target} (old binary moved to ${oldPath}).` }
    }

    const tmpStage = path.join(dir, `.mitsucode-update-${process.pid}-${Date.now()}`)
    fs.copyFileSync(input.newBinaryPath, tmpStage)
    fs.chmodSync(tmpStage, 0o755)

    let hasBackup = false
    if (fs.existsSync(target)) {
      fs.copyFileSync(target, backupPath)
      hasBackup = true
    }

    try {
      fs.renameSync(tmpStage, target)
      if (hasBackup && fs.existsSync(backupPath)) fs.unlinkSync(backupPath)
      return { ok: true, message: `Atomically updated ${target}.` }
    } catch (renameErr) {
      if (fs.existsSync(tmpStage)) {
        try {
          fs.unlinkSync(tmpStage)
        } catch {
          // ignore
        }
      }
      if (hasBackup && fs.existsSync(backupPath)) {
        try {
          fs.renameSync(backupPath, target)
        } catch {
          // ignore
        }
      }
      throw renameErr
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === "EACCES" || code === "EPERM") {
      return {
        ok: false,
        message: `Permission denied replacing ${target}. Run with sudo (e.g. \`sudo mitsucode update\`) or replace manually from ${input.newBinaryPath}.`,
      }
    }
    return {
      ok: false,
      message: `Failed to replace ${target}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function checkForMitsuUpdate(options?: {
  readonly currentVersion?: string
  readonly requestedVersion?: string
  readonly repo?: string
  readonly fetchImpl?: typeof fetch
}): Promise<UpdateCheckResult> {
  const currentVersion = options?.currentVersion ?? MITSUCODE_VERSION
  const repo = options?.repo ?? resolveReleaseRepo()
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const tag = options?.requestedVersion
    ? options.requestedVersion.startsWith("v")
      ? options.requestedVersion
      : `v${options.requestedVersion}`
    : undefined
  const url = tag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`

  try {
    const res = await fetchFn(url, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": `MitsuCode/${currentVersion}`,
      },
      signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
    })
    if (res.status === 403 || res.status === 429) {
      return {
        ok: false,
        currentVersion,
        updateAvailable: false,
        message: "GitHub Releases API rate-limited. Try again later or set GITHUB_TOKEN.",
      }
    }
    if (res.status === 404) {
      return {
        ok: false,
        currentVersion,
        updateAvailable: false,
        message: `No published GitHub release found for ${repo}${tag ? ` (${tag})` : ""}.`,
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        currentVersion,
        updateAvailable: false,
        message: `GitHub Releases API returned HTTP ${res.status}.`,
      }
    }
    const data = (await res.json()) as { tag_name?: string; html_url?: string }
    const latestTag = data.tag_name?.trim()
    if (!latestTag) {
      return { ok: false, currentVersion, updateAvailable: false, message: "Release response missing tag_name." }
    }
    const latestVersion = latestTag.replace(/^v/, "")
    const updateAvailable = compareSemver(latestVersion, currentVersion) > 0
    return {
      ok: true,
      currentVersion,
      latestVersion,
      latestTag,
      updateAvailable,
      releaseUrl: data.html_url,
      message: updateAvailable
        ? `Update available: v${currentVersion} -> v${latestVersion} (${latestTag}). Run \`mitsucode update\` to install.`
        : `MitsuCode v${currentVersion} is already up to date (latest: ${latestTag}).`,
    }
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      updateAvailable: false,
      message: `Unable to check for updates (offline or timeout): ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function runMitsuSelfUpdate(options?: {
  readonly checkOnly?: boolean
  readonly requestedVersion?: string
  readonly force?: boolean
  readonly repo?: string
  readonly currentVersion?: string
  readonly execPath?: string
  readonly argv?: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly fetchImpl?: typeof fetch
}): Promise<UpdateApplyResult> {
  const currentVersion = options?.currentVersion ?? MITSUCODE_VERSION
  const platform = options?.platform ?? process.platform
  const arch = options?.arch ?? process.arch
  const execPath = options?.execPath ?? process.execPath
  const argv = options?.argv ?? process.argv
  const fetchFn = options?.fetchImpl ?? globalThis.fetch
  const repo = options?.repo ?? resolveReleaseRepo()

  cleanupWindowsOldBinary(execPath, platform)

  const check = await checkForMitsuUpdate({
    currentVersion,
    requestedVersion: options?.requestedVersion,
    repo,
    fetchImpl: fetchFn,
  })
  if (options?.checkOnly || !check.ok) {
    return {
      ok: check.ok,
      updated: false,
      currentVersion,
      targetVersion: check.latestVersion,
      message: check.message,
    }
  }

  if (!check.updateAvailable && !options?.force && !options?.requestedVersion) {
    return {
      ok: true,
      updated: false,
      currentVersion,
      targetVersion: check.latestVersion,
      message: check.message,
    }
  }

  if (isRunningInDevSourceMode(execPath, argv)) {
    return {
      ok: true,
      updated: false,
      devMode: true,
      currentVersion,
      targetVersion: check.latestVersion,
      message: `MitsuCode is running from source (${path.basename(execPath)}). Update with: \`git pull && bun run build:release\`.`,
    }
  }

  const artifact = resolveReleaseArtifact(platform, arch)
  if (!artifact) {
    return {
      ok: false,
      updated: false,
      currentVersion,
      targetVersion: check.latestVersion,
      message: `No prebuilt release artifact for ${platform}/${arch}.`,
    }
  }

  const tag = check.latestTag!
  const baseUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-update-"))

  try {
    const [archiveRes, checksumRes] = await Promise.all([
      fetchFn(`${baseUrl}/${artifact.archiveName}`, { signal: AbortSignal.timeout(30_000) }),
      fetchFn(`${baseUrl}/checksums.txt`, { signal: AbortSignal.timeout(10_000) }),
    ])
    if (!archiveRes.ok) {
      return { ok: false, updated: false, currentVersion, message: `Failed to download ${artifact.archiveName} (HTTP ${archiveRes.status}).` }
    }
    if (!checksumRes.ok) {
      return { ok: false, updated: false, currentVersion, message: `Failed to download checksums.txt (HTTP ${checksumRes.status}).` }
    }

    const archiveBytes = Buffer.from(await archiveRes.arrayBuffer())
    const checksumsTxt = await checksumRes.text()
    const verified = verifyArtifactChecksum(artifact.archiveName, archiveBytes, checksumsTxt)
    if (!verified.ok) {
      return { ok: false, updated: false, currentVersion, message: verified.message }
    }

    const archivePath = path.join(tmpDir, artifact.archiveName)
    fs.writeFileSync(archivePath, archiveBytes)

    const extractDir = path.join(tmpDir, "extracted")
    fs.mkdirSync(extractDir, { recursive: true })
    if (artifact.archiveKind === "tar.gz") {
      const tarRes = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], { encoding: "utf8", timeout: 15_000, shell: false })
      if (tarRes.status !== 0) {
        return { ok: false, updated: false, currentVersion, message: `Failed to extract archive: ${tarRes.stderr}` }
      }
    } else {
      const zipRes = spawnSync(
        "powershell",
        ["-NoProfile", "-Command", `Expand-Archive -Path '${archivePath}' -DestinationPath '${extractDir}' -Force`],
        { encoding: "utf8", timeout: 20_000, shell: false },
      )
      if (zipRes.status !== 0) {
        return { ok: false, updated: false, currentVersion, message: `Failed to extract zip: ${zipRes.stderr}` }
      }
    }

    const extractedBin = path.join(extractDir, artifact.binaryName)
    if (!fs.existsSync(extractedBin)) {
      return { ok: false, updated: false, currentVersion, message: `Extracted archive did not contain ${artifact.binaryName}.` }
    }

    // Verify new binary runs cleanly
    const verCheck = spawnSync(extractedBin, ["--version"], { encoding: "utf8", timeout: 5_000, shell: false })
    if (verCheck.status !== 0) {
      return { ok: false, updated: false, currentVersion, message: `Downloaded binary failed --version sanity check.` }
    }

    const replaced = replaceBinaryAtomically({ targetPath: execPath, newBinaryPath: extractedBin, platform })
    return {
      ok: replaced.ok,
      updated: replaced.ok,
      currentVersion,
      targetVersion: check.latestVersion,
      message: replaced.ok ? `Updated MitsuCode v${currentVersion} -> v${check.latestVersion}. ${verified.message}` : replaced.message,
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
}
