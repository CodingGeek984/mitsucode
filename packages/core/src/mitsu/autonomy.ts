import fs from "node:fs"
import path from "node:path"

export type AutonomyMode = "guided" | "auto" | "free"

export interface AutonomyConfig {
  readonly mode: AutonomyMode
  readonly updatedAt: string
}

export const AUTO_MODE_PHASES = ["inventory", "scan", "verify", "critic"] as const
export type AutoModePhase = (typeof AUTO_MODE_PHASES)[number]

export function autonomyConfigPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "autonomy.json")
}

export function getAutonomyMode(workspaceRoot: string): AutonomyMode {
  const file = autonomyConfigPath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return "guided"
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AutonomyConfig>
    if (parsed.mode === "guided" || parsed.mode === "auto" || parsed.mode === "free") {
      return parsed.mode
    }
  } catch {
    // ignore
  }
  return "guided"
}

export function setAutonomyMode(workspaceRoot: string, mode: AutonomyMode): AutonomyConfig {
  const root = path.resolve(workspaceRoot)
  fs.mkdirSync(path.join(root, ".mitsucode"), { recursive: true })
  const cfg: AutonomyConfig = { mode, updatedAt: new Date().toISOString() }
  fs.writeFileSync(autonomyConfigPath(root), `${JSON.stringify(cfg, null, 2)}\n`, "utf8")
  return cfg
}

export function describeAutonomyMode(mode: AutonomyMode): string {
  if (mode === "guided") {
    return "GUIDED (default): asks confirmation before active checks or tool runs."
  }
  if (mode === "auto") {
    return `AUTO: runs sequential phases (${AUTO_MODE_PHASES.join(" -> ")}) strictly within /scope.`
  }
  return "FREE: direct prompt dispatch to the selected subagent without phase gating."
}
