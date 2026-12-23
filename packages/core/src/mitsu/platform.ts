import { spawnSync } from "node:child_process"
import os from "node:os"
import path from "node:path"

export interface PlatformEnvOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly homedir?: string
}

/**
 * Resolves the MitsuCode user configuration directory across Linux, macOS, and Windows.
 * Precedence: explicit override -> MITSUCODE_CONFIG_DIR -> XDG_CONFIG_HOME -> APPDATA (win32) -> ~/.config/mitsucode.
 */
export function resolveMitsuConfigDir(overrideDir?: string, options?: PlatformEnvOptions): string {
  if (overrideDir?.trim()) return path.resolve(overrideDir.trim())
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const home = options?.homedir ?? os.homedir()

  const envConfig = env.MITSUCODE_CONFIG_DIR?.trim()
  if (envConfig) return path.resolve(envConfig)

  const xdgConfig = env.XDG_CONFIG_HOME?.trim()
  if (xdgConfig) return path.join(xdgConfig, "mitsucode")

  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || env.LOCALAPPDATA?.trim()
    if (appData) return path.join(appData, "mitsucode")
  }

  return path.join(home, ".config", "mitsucode")
}

/**
 * Resolves the MitsuCode persistent data directory across Linux, macOS, and Windows.
 * Precedence: explicit override -> XDG_DATA_HOME -> LOCALAPPDATA (win32) -> ~/.local/share/mitsucode.
 */
export function resolveMitsuDataDir(
  subdir?: string,
  overrideDir?: string,
  options?: PlatformEnvOptions,
): string {
  if (overrideDir?.trim()) return path.resolve(overrideDir.trim())
  const env = options?.env ?? process.env
  const platform = options?.platform ?? process.platform
  const home = options?.homedir ?? os.homedir()
  const extra = subdir ? [subdir] : []

  const xdgData = env.XDG_DATA_HOME?.trim()
  if (xdgData) return path.join(xdgData, "mitsucode", ...extra)

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || env.APPDATA?.trim()
    if (localAppData) return path.join(localAppData, "mitsucode", ...extra)
  }

  return path.join(home, ".local", "share", "mitsucode", ...extra)
}

/**
 * Resolves a binary on PATH using Bun.which when available, falling back to `where` on Windows
 * and `which` on POSIX systems.
 */
export function resolveBinaryPath(
  bin: string,
  options?: {
    readonly platform?: NodeJS.Platform
    readonly bunWhich?: (cmd: string) => string | null
    readonly spawnImpl?: typeof spawnSync
  },
): string | undefined {
  const clean = bin.trim()
  if (!clean) return undefined

  const bunWhichFn =
    options?.bunWhich ??
    (typeof Bun !== "undefined" && typeof Bun.which === "function" ? (cmd: string) => Bun.which(cmd) : undefined)

  if (bunWhichFn) {
    try {
      const found = bunWhichFn(clean)
      if (typeof found === "string" && found.trim().length > 0) {
        return found.trim()
      }
    } catch {
      // fall through to OS lookup
    }
  }

  const platform = options?.platform ?? process.platform
  const spawnFn = options?.spawnImpl ?? spawnSync
  const lookupCmd = platform === "win32" ? "where" : "which"

  try {
    const res = spawnFn(lookupCmd, [clean], { encoding: "utf8", timeout: 2_000, shell: false })
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim()) {
      const first = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (first) return first
    }
  } catch {
    // ignore lookup failure
  }

  return undefined
}

/**
 * Terminates a child process and its entire process tree safely across Linux, macOS, and Windows.
 * Uses `taskkill /PID <pid> /T /F` on Windows and negative-PID process-group signaling on POSIX.
 */
export function terminateProcessTree(
  pid: number,
  options?: {
    readonly platform?: NodeJS.Platform
    readonly killImpl?: (targetPid: number, signal?: NodeJS.Signals | number) => boolean | void
    readonly spawnImpl?: typeof spawnSync
  },
): void {
  if (!Number.isInteger(pid) || pid <= 0) return

  const platform = options?.platform ?? process.platform
  const killFn = options?.killImpl ?? ((target: number, sig?: NodeJS.Signals | number) => process.kill(target, sig))
  const spawnFn = options?.spawnImpl ?? spawnSync

  if (platform === "win32") {
    try {
      const res = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 3_000,
        shell: false,
      })
      if (res.status === 0) return
    } catch {
      // fall back to direct process.kill
    }
    try {
      killFn(pid, "SIGTERM")
    } catch {
      // already exited
    }
    return
  }

  try {
    // Negative PID targets the entire POSIX process group
    killFn(-pid, "SIGTERM")
  } catch {
    try {
      killFn(pid, "SIGTERM")
    } catch {
      // already exited
    }
  }
}
