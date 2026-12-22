import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

export interface SandboxConfig {
  readonly enabled: boolean
  readonly image: string
  readonly network: string
  readonly cpus: string
  readonly memory: string
  readonly updatedAt: string
}

export const DEFAULT_SANDBOX_CONFIG: SandboxConfig = {
  enabled: false,
  image: "alpine:3.20",
  network: "none",
  cpus: "1",
  memory: "512m",
  updatedAt: new Date(0).toISOString(),
}

export function sandboxConfigPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "sandbox.json")
}

export function getSandboxConfig(workspaceRoot: string): SandboxConfig {
  const file = sandboxConfigPath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_SANDBOX_CONFIG }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SandboxConfig>
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : false,
      image: typeof parsed.image === "string" && parsed.image.trim() ? parsed.image.trim() : DEFAULT_SANDBOX_CONFIG.image,
      network: typeof parsed.network === "string" && parsed.network.trim() ? parsed.network.trim() : DEFAULT_SANDBOX_CONFIG.network,
      cpus: typeof parsed.cpus === "string" && parsed.cpus.trim() ? parsed.cpus.trim() : DEFAULT_SANDBOX_CONFIG.cpus,
      memory: typeof parsed.memory === "string" && parsed.memory.trim() ? parsed.memory.trim() : DEFAULT_SANDBOX_CONFIG.memory,
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    }
  } catch {
    return { ...DEFAULT_SANDBOX_CONFIG }
  }
}

export function setSandboxEnabled(workspaceRoot: string, enabled: boolean): SandboxConfig {
  const root = path.resolve(workspaceRoot)
  const prev = getSandboxConfig(root)
  const next: SandboxConfig = { ...prev, enabled, updatedAt: new Date().toISOString() }
  fs.mkdirSync(path.join(root, ".mitsucode"), { recursive: true })
  fs.writeFileSync(sandboxConfigPath(root), `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return next
}

export function checkDockerStatus(
  execImpl?: (args: readonly string[]) => { status: number; stdout: string; stderr: string },
): { readonly available: boolean; readonly version?: string; readonly message: string } {
  const runner =
    execImpl ??
    ((args: readonly string[]) => {
      const res = spawnSync("docker", [...args], { encoding: "utf8", timeout: 3_000, shell: false })
      return {
        status: res.status ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? (res.error ? res.error.message : ""),
      }
    })
  const ver = runner(["info", "--format", "{{.ServerVersion}}"])
  if (ver.status === 0 && ver.stdout.trim()) {
    return {
      available: true,
      version: ver.stdout.trim(),
      message: `Docker daemon ready (v${ver.stdout.trim()})`,
    }
  }
  return {
    available: false,
    message: `Docker daemon unavailable (${ver.stderr.trim().slice(0, 120) || "not running or not installed"})`,
  }
}

export function buildSandboxDockerArgs(
  workspaceRoot: string,
  commandArgs: readonly string[],
  configOverride?: Partial<SandboxConfig>,
): string[] {
  const cfg = { ...getSandboxConfig(workspaceRoot), ...configOverride }
  const root = path.resolve(workspaceRoot)
  return [
    "run",
    "--rm",
    "--read-only",
    `--network=${cfg.network}`,
    `--cpus=${cfg.cpus}`,
    `--memory=${cfg.memory}`,
    "--pids-limit=128",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "-v",
    `${root}:/workspace:ro`,
    "-w",
    "/workspace",
    cfg.image,
    ...commandArgs,
  ]
}

export function runInDockerSandbox(
  workspaceRoot: string,
  commandArgs: readonly string[],
  options?: {
    readonly configOverride?: Partial<SandboxConfig>
    readonly timeoutMs?: number
    readonly execImpl?: (args: readonly string[], timeoutMs: number) => { status: number; stdout: string; stderr: string }
  },
): { readonly ok: boolean; readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly dockerArgs: string[] } {
  const dockerArgs = buildSandboxDockerArgs(workspaceRoot, commandArgs, options?.configOverride)
  const timeoutMs = options?.timeoutMs ?? 30_000
  const runner =
    options?.execImpl ??
    ((args: readonly string[], ms: number) => {
      const res = spawnSync("docker", [...args], { encoding: "utf8", timeout: ms, shell: false, maxBuffer: 2 * 1024 * 1024 })
      return {
        status: res.status ?? 1,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? (res.error ? res.error.message : ""),
      }
    })
  const res = runner(dockerArgs, timeoutMs)
  return {
    ok: res.status === 0,
    exitCode: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    dockerArgs,
  }
}
