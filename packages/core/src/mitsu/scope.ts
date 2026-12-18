import fs from "fs"
import os from "os"
import path from "path"

export type ScopeMode = "LOCKED" | "CUSTOM" | "UNLOCKED"
export type ScopeAction = "read" | "write" | "delete"

export interface ScopeConfig {
  mode: ScopeMode
  allowedRoots: string[]
  readOnlyPaths: string[]
  denyPaths: string[]
}

export interface ScopeDecision {
  readonly allowed: boolean
  readonly reason: string
  readonly rule: string
}

export const DEFAULT_SCOPE_CONFIG: ScopeConfig = {
  mode: "LOCKED",
  allowedRoots: ["."],
  readOnlyPaths: [".git/**", "package-lock.json", "bun.lockb"],
  denyPaths: [
    "**/.env",
    "**/.env.*",
    "!**/.env.example",
    "**/*.pem",
    "**/*.key",
    "**/*.p12",
    "**/id_rsa*",
    "**/id_ed25519*",
    "**/*credentials*.json",
    "**/*secret*",
  ],
}

const listeners = new Set<() => void>()

function cloneDefaultConfig(): ScopeConfig {
  return {
    mode: DEFAULT_SCOPE_CONFIG.mode,
    allowedRoots: [...DEFAULT_SCOPE_CONFIG.allowedRoots],
    readOnlyPaths: [...DEFAULT_SCOPE_CONFIG.readOnlyPaths],
    denyPaths: [...DEFAULT_SCOPE_CONFIG.denyPaths],
  }
}

export function scopeConfigPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "scope.json")
}

export function getScopeConfig(workspaceRoot: string): ScopeConfig {
  const file = scopeConfigPath(workspaceRoot)
  try {
    if (!fs.existsSync(file)) return cloneDefaultConfig()
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<ScopeConfig>
    const mode: ScopeMode =
      parsed.mode === "LOCKED" || parsed.mode === "CUSTOM" || parsed.mode === "UNLOCKED"
        ? parsed.mode
        : DEFAULT_SCOPE_CONFIG.mode
    return {
      mode,
      allowedRoots: Array.isArray(parsed.allowedRoots)
        ? parsed.allowedRoots.filter((item): item is string => typeof item === "string")
        : [...DEFAULT_SCOPE_CONFIG.allowedRoots],
      readOnlyPaths: Array.isArray(parsed.readOnlyPaths)
        ? parsed.readOnlyPaths.filter((item): item is string => typeof item === "string")
        : [...DEFAULT_SCOPE_CONFIG.readOnlyPaths],
      denyPaths: Array.isArray(parsed.denyPaths)
        ? parsed.denyPaths.filter((item): item is string => typeof item === "string")
        : [...DEFAULT_SCOPE_CONFIG.denyPaths],
    }
  } catch {
    return cloneDefaultConfig()
  }
}

export function saveScopeConfig(workspaceRoot: string, config: ScopeConfig): ScopeConfig {
  const root = path.resolve(workspaceRoot)
  const dir = path.join(root, ".mitsucode")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(scopeConfigPath(root), `${JSON.stringify(config, null, 2)}\n`, "utf8")
  for (const listener of listeners) listener()
  return config
}

export function initScopeConfig(workspaceRoot: string): ScopeConfig {
  const existing = getScopeConfig(workspaceRoot)
  return saveScopeConfig(workspaceRoot, existing)
}

export function setScopeMode(workspaceRoot: string, mode: ScopeMode): ScopeConfig {
  const current = getScopeConfig(workspaceRoot)
  return saveScopeConfig(workspaceRoot, { ...current, mode })
}

export function addAllowedRoot(workspaceRoot: string, rootPath: string): ScopeConfig {
  const current = getScopeConfig(workspaceRoot)
  const trimmed = rootPath.trim()
  const nextRoots = current.allowedRoots.includes(trimmed)
    ? current.allowedRoots
    : [...current.allowedRoots, trimmed]
  const nextMode: ScopeMode = current.mode === "UNLOCKED" ? "UNLOCKED" : "CUSTOM"
  return saveScopeConfig(workspaceRoot, {
    ...current,
    mode: nextMode,
    allowedRoots: nextRoots,
  })
}

export function addDenyPattern(workspaceRoot: string, pattern: string): ScopeConfig {
  const current = getScopeConfig(workspaceRoot)
  const trimmed = pattern.trim()
  const nextDeny = current.denyPaths.includes(trimmed) ? current.denyPaths : [...current.denyPaths, trimmed]
  return saveScopeConfig(workspaceRoot, {
    ...current,
    denyPaths: nextDeny,
  })
}

export function subscribeScopeConfig(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function expandTilde(input: string): string {
  if (input === "~") return os.homedir()
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2))
  }
  return input
}

/**
 * Resolves relative paths, `~`, and symlinks safely. For paths that do not exist yet,
 * resolves the nearest existing ancestor via `fs.realpathSync` and re-appends the remaining segments.
 */
export function resolveCanonicalPath(targetPath: string, workspaceRoot: string): string {
  const expanded = expandTilde(targetPath)
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(path.resolve(workspaceRoot), expanded)

  try {
    return fs.realpathSync(resolved)
  } catch {
    // Walk upward until we find an existing ancestor so symlinked parent directories are still resolved.
    const suffix: string[] = []
    let cursor = resolved
    while (true) {
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      suffix.unshift(path.basename(cursor))
      cursor = parent
      try {
        const realAncestor = fs.realpathSync(cursor)
        return path.join(realAncestor, ...suffix)
      } catch {
        // Keep walking up.
      }
    }
  }
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/")
}

function isWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalTarget)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

function globToRegExp(glob: string): RegExp {
  const normalized = toPosix(glob).replace(/^\.\//, "")
  let out = "^"
  let i = 0
  while (i < normalized.length) {
    if (normalized.startsWith("**/", i)) {
      out += "(?:.*/)?"
      i += 3
      continue
    }
    if (normalized.startsWith("/**", i)) {
      out += "(?:/.*)?"
      i += 3
      continue
    }
    if (normalized.startsWith("**", i)) {
      out += ".*"
      i += 2
      continue
    }
    const ch = normalized[i]!
    if (ch === "*") {
      out += "[^/]*"
    } else if (ch === "?") {
      out += "[^/]"
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
    i++
  }
  out += "$"
  return new RegExp(out, "i")
}

function matchGlob(candidate: string, pattern: string): boolean {
  const cleanCandidate = toPosix(candidate).replace(/^\.\//, "").replace(/^\/+/, "")
  const re = globToRegExp(pattern)
  return re.test(cleanCandidate) || re.test(toPosix(candidate))
}

function matchDenyPatterns(candidates: readonly string[], patterns: readonly string[]): string | undefined {
  let matched: string | undefined
  for (const raw of patterns) {
    const negated = raw.startsWith("!")
    const pattern = negated ? raw.slice(1) : raw
    if (!pattern) continue
    const hit = candidates.some((candidate) => matchGlob(candidate, pattern))
    if (!hit) continue
    matched = negated ? undefined : raw
  }
  return matched
}

function matchReadOnlyPatterns(candidates: readonly string[], patterns: readonly string[]): string | undefined {
  for (const pattern of patterns) {
    if (!pattern) continue
    if (candidates.some((candidate) => matchGlob(candidate, pattern))) {
      return pattern
    }
  }
  return undefined
}

export function isPathDenied(targetPath: string, workspaceRoot: string, configOverride?: ScopeConfig): boolean {
  const config = configOverride ?? getScopeConfig(workspaceRoot)
  if (config.mode === "UNLOCKED") return false
  const canonicalWorkspace = resolveCanonicalPath(".", workspaceRoot)
  const canonicalTarget = resolveCanonicalPath(targetPath, workspaceRoot)
  const inWorkspace = isWithinRoot(canonicalTarget, canonicalWorkspace)
  const rel = inWorkspace ? toPosix(path.relative(canonicalWorkspace, canonicalTarget)) : toPosix(canonicalTarget)
  const candidates = rel ? [rel, toPosix(canonicalTarget)] : [toPosix(canonicalTarget)]
  return matchDenyPatterns(candidates, config.denyPaths) !== undefined
}

export function checkPathAccess(
  targetPath: string,
  action: ScopeAction,
  workspaceRoot: string,
  configOverride?: ScopeConfig,
): ScopeDecision {
  const config = configOverride ?? getScopeConfig(workspaceRoot)
  const canonicalWorkspace = resolveCanonicalPath(".", workspaceRoot)
  const canonicalTarget = resolveCanonicalPath(targetPath, workspaceRoot)
  const inWorkspace = isWithinRoot(canonicalTarget, canonicalWorkspace)
  const rel = inWorkspace ? toPosix(path.relative(canonicalWorkspace, canonicalTarget)) : toPosix(canonicalTarget)
  const candidates = rel ? [rel, toPosix(canonicalTarget)] : [toPosix(canonicalTarget)]

  if (config.mode === "UNLOCKED") {
    if (!inWorkspace) {
      logScopeEvent(workspaceRoot, {
        mode: config.mode,
        action,
        targetPath,
        rule: "UNLOCKED_OUTSIDE_WORKSPACE",
        reason: `Access outside workspace (${canonicalTarget}) permitted because scope is UNLOCKED`,
        allowed: true,
      })
    }
    return {
      allowed: true,
      reason: "Scope is UNLOCKED",
      rule: "MODE_UNLOCKED",
    }
  }

  // 1. Protect .mitsucode/ control directory from arbitrary model writes/deletes.
  if (action !== "read" && (rel === ".mitsucode" || rel.startsWith(".mitsucode/"))) {
    return {
      allowed: false,
      reason: "Control directory .mitsucode/ is protected from model modifications",
      rule: "PROTECTED_MITSUCODE_DIR",
    }
  }

  // 2. Enforce denyPaths (active in both LOCKED and CUSTOM, supporting ! negations).
  const deniedRule = matchDenyPatterns(candidates, config.denyPaths)
  if (deniedRule) {
    return {
      allowed: false,
      reason: `Path matches sensitive deny pattern "${deniedRule}"`,
      rule: `DENY_PATH(${deniedRule})`,
    }
  }

  // 3. Enforce allowedRoots containment.
  const canonicalRoots = config.allowedRoots.map((entry) => resolveCanonicalPath(entry, workspaceRoot))
  const withinAllowed = canonicalRoots.some((root) => isWithinRoot(canonicalTarget, root))
  if (!withinAllowed) {
    return {
      allowed: false,
      reason: `Resolved path "${canonicalTarget}" is outside allowed scope roots`,
      rule: "OUTSIDE_ALLOWED_ROOTS",
    }
  }

  // 4. Enforce readOnlyPaths for write/delete actions.
  if (action !== "read") {
    const roRule = matchReadOnlyPatterns(candidates, config.readOnlyPaths)
    if (roRule) {
      return {
        allowed: false,
        reason: `Path matches read-only rule "${roRule}"`,
        rule: `READ_ONLY_PATH(${roRule})`,
      }
    }
  }

  return {
    allowed: true,
    reason: "Access allowed by scope policy",
    rule: "ALLOWED",
  }
}

export function formatScopeBlocked(action: ScopeAction, targetPath: string, decision: ScopeDecision): string {
  return `[MitsuCode SCOPE BLOCKED] Action ${action} on ${targetPath} denied by rule ${decision.rule}: ${decision.reason}.`
}

export function logScopeEvent(
  workspaceRoot: string,
  entry: {
    readonly mode: ScopeMode
    readonly action: ScopeAction
    readonly targetPath: string
    readonly rule: string
    readonly reason: string
    readonly allowed: boolean
  },
): void {
  try {
    const root = path.resolve(workspaceRoot)
    const dir = path.join(root, ".mitsucode")
    fs.mkdirSync(dir, { recursive: true })
    const logPath = path.join(dir, "scope.log")
    const timestamp = new Date().toISOString()
    const tag = entry.allowed ? "LOG" : "BLOCKED"
    const line = `[${timestamp}] [${tag}] mode=${entry.mode} action=${entry.action} path=${JSON.stringify(entry.targetPath)} rule=${entry.rule} reason=${JSON.stringify(entry.reason)}\n`
    fs.appendFileSync(logPath, line, "utf8")
  } catch {
    // Logging must never crash tool execution.
  }
}
