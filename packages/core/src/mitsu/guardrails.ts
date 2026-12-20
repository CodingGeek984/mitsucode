import fs from "fs"
import path from "path"

export type GuardLevel = "SAFE" | "WARN" | "DANGER"
export type GuardMode = "ON" | "STRICT" | "OFF"

export interface GuardEvaluation {
  readonly level: GuardLevel
  readonly ruleId: string
  readonly reason: string
  readonly matched: string
}

interface GuardRule {
  readonly level: "WARN" | "DANGER"
  readonly ruleId: string
  readonly reason: string
  readonly pattern: RegExp
}

const DANGER_RULES: readonly GuardRule[] = [
  {
    level: "DANGER",
    ruleId: "FORK_BOMB",
    reason: "Fork bomb detected — would exhaust system processes",
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },
  {
    level: "DANGER",
    ruleId: "DESTRUCTIVE_RM_SYSTEM",
    reason: "Destructive recursive deletion targeting root, home, wildcard, parent, or system directory",
    pattern:
      /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*|-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*|(?:-[a-zA-Z]*r[a-zA-Z]*\s+-[a-zA-Z]*f[a-zA-Z]*)|(?:-[a-zA-Z]*f[a-zA-Z]*\s+-[a-zA-Z]*r[a-zA-Z]*)|--recursive[^\n]*--force|--force[^\n]*--recursive)(?:\s+--no-preserve-root)?\s+(?:\/(?:\*|\s|$|;|&|\|)|~(?:\/\*?|\/|\s|$|;|&|\|)|\*|\.\.(?:\/[^\s;|&]*|\s|$|;|&|\|)|\/(?:etc|usr|var|boot|home|bin|sbin|lib|sys|proc|dev)(?:\/|\s|$|;|&|\|))/,
  },
  {
    level: "DANGER",
    ruleId: "DISK_WIPE_MKFS",
    reason: "Filesystem formatting command (mkfs) can destroy disk data",
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  },
  {
    level: "DANGER",
    ruleId: "DISK_WIPE_DD",
    reason: "Low-level disk copy (dd if=) can overwrite partitions or devices",
    pattern: /\bdd\b[^\n]*\bif=/i,
  },
  {
    level: "DANGER",
    ruleId: "RAW_BLOCK_DEVICE_WRITE",
    reason: "Direct write to raw block device (/dev/sd* or /dev/nvme*)",
    pattern: /(?:>|of=)\s*\/dev\/(?:sd[a-z0-9]*|nvme\d+n\d+(?:p\d+)?|hd[a-z0-9]*|vd[a-z0-9]*|xvd[a-z0-9]*)/i,
  },
  {
    level: "DANGER",
    ruleId: "REMOTE_SCRIPT_PIPE_EXEC",
    reason: "Piping remote script directly into a shell without inspection",
    pattern: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:\/usr\/bin\/|\/bin\/)?(?:ba|z|da|a|k|c)?sh\b/i,
  },
  {
    level: "DANGER",
    ruleId: "DOCKER_MASS_PRUNE",
    reason: "Mass Docker cleanup/removal command",
    pattern:
      /\bdocker\s+(?:(?:system|volume)\s+prune\b|rm\s+-[a-zA-Z]*f[a-zA-Z]*\s+\$\(\s*docker\s+ps\b)/i,
  },
  {
    level: "DANGER",
    ruleId: "SYSTEM_SECRET_ACCESS",
    reason: "Direct access to SSH/AWS/Kube/GPG credentials or system password shadow file (/etc/shadow)",
    pattern:
      /(?:~|\$HOME|\/home\/[^/\s]+|\/root)\/(?:\.ssh|\.aws\/credentials|\.kube\/config|\.gnupg|\.netrc)(?:\/|\b)|\/etc\/shadow\b/,
  },
  {
    level: "DANGER",
    ruleId: "ENV_EXFILTRATION",
    reason: "Potential exfiltration of .env or environment secrets over network tool",
    pattern:
      /(?:\b(?:curl|wget|nc|ncat)\b[^\n]*\.env(?:\.[a-zA-Z0-9_-]+)?\b|(?:\.env(?:\.[a-zA-Z0-9_-]+)?\b|\b(?:printenv|env)\b)[^\n]*\|\s*(?:curl|wget|nc|ncat)\b)/i,
  },
]

const WARN_RULES: readonly GuardRule[] = [
  {
    level: "WARN",
    ruleId: "SUDO_EXEC",
    reason: "Command requests elevated root privileges via sudo",
    pattern: /\bsudo\b/,
  },
  {
    level: "WARN",
    ruleId: "UNSAFE_CHMOD",
    reason: "Overly permissive or recursive chmod operation",
    pattern: /\bchmod\s+(?:(?:-[a-zA-Z]*\s+)*(?:0?777|a\+rwx)\b|-[a-zA-Z]*R)/,
  },
  {
    level: "WARN",
    ruleId: "RECURSIVE_CHOWN",
    reason: "Recursive ownership change via chown -R",
    pattern: /\bchown\s+-[a-zA-Z]*R/,
  },
  {
    level: "WARN",
    ruleId: "GIT_FORCE_PUSH",
    reason: "Force-pushing git history can overwrite remote commits",
    pattern: /\bgit\s+push\b[^\n]*(?:--force(?:-with-lease)?|\s-f\b)/,
  },
  {
    level: "WARN",
    ruleId: "GIT_RESET_HARD",
    reason: "git reset --hard discards uncommitted local changes",
    pattern: /\bgit\s+reset\s+--hard\b/,
  },
  {
    level: "WARN",
    ruleId: "GIT_CLEAN_FORCE",
    reason: "git clean -fd permanently removes untracked files and directories",
    pattern: /\bgit\s+clean\s+(?:-[a-zA-Z]*f[a-zA-Z]*d|-[a-zA-Z]*d[a-zA-Z]*f)/,
  },
  {
    level: "WARN",
    ruleId: "PROJECT_RECURSIVE_RM",
    reason: "Recursive file deletion (rm -r / rm -rf)",
    pattern: /\brm\s+(?:-[a-zA-Z]*r|--recursive\b)/,
  },
  {
    level: "WARN",
    ruleId: "DOCKER_MUTATION",
    reason: "Stopping or removing Docker containers",
    pattern: /\bdocker\s+(?:rm|stop)\b/,
  },
  {
    level: "WARN",
    ruleId: "FORCE_KILL",
    reason: "Force-killing a process with SIGKILL (kill -9)",
    pattern: /\bkill\s+(?:-9|-SIGKILL|-KILL)\b/,
  },
  {
    level: "WARN",
    ruleId: "SYSTEMCTL_EXEC",
    reason: "Modifying or interacting with system services via systemctl",
    pattern: /\bsystemctl\b/,
  },
  {
    level: "WARN",
    ruleId: "NETWORK_UTILITY",
    reason: "Network utility invocation (curl/wget/nc/ncat/nmap)",
    pattern: /\b(?:curl|wget|nc|ncat|nmap)\b/,
  },
]

const STRICT_WRITE_OR_NET_RULE: GuardRule = {
  level: "WARN",
  ruleId: "STRICT_WRITE_OR_NET",
  reason: "STRICT mode requires confirmation for shell write or network operations",
  pattern:
    /(?:>>?|\b(?:tee|mv|cp|rm|mkdir|touch|ln|unlink|truncate|ssh|scp|rsync|sftp|ftp|telnet|ping|dig|nslookup)\b|\bsed\s+-[a-zA-Z]*i|\bgit\s+(?:commit|push|pull|fetch|checkout|merge|rebase)\b)/,
}

const memoryModes = new Map<string, GuardMode>()
const listeners = new Set<() => void>()
let fallbackMode: GuardMode = "ON"

function normalizeRoot(workspaceRoot?: string): string | undefined {
  if (!workspaceRoot) return undefined
  return path.resolve(workspaceRoot)
}

function guardConfigPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".mitsucode", "guard.json")
}

export function evaluateCommand(cmd: string): GuardEvaluation {
  const input = cmd.trim()
  if (!input) {
    return { level: "SAFE", ruleId: "SAFE", reason: "Empty command", matched: "" }
  }

  for (const rule of DANGER_RULES) {
    const match = rule.pattern.exec(input)
    if (match) {
      return {
        level: rule.level,
        ruleId: rule.ruleId,
        reason: rule.reason,
        matched: match[0].trim(),
      }
    }
  }

  for (const rule of WARN_RULES) {
    const match = rule.pattern.exec(input)
    if (match) {
      return {
        level: rule.level,
        ruleId: rule.ruleId,
        reason: rule.reason,
        matched: match[0].trim(),
      }
    }
  }

  return {
    level: "SAFE",
    ruleId: "SAFE",
    reason: "Command passed guardrail checks",
    matched: "",
  }
}

export function evaluateCommandForMode(cmd: string, mode: GuardMode): GuardEvaluation {
  if (mode === "OFF") {
    return { level: "SAFE", ruleId: "GUARD_OFF", reason: "Guardrails disabled", matched: "" }
  }
  const base = evaluateCommand(cmd)
  if (base.level !== "SAFE" || mode !== "STRICT") return base

  const strictMatch = STRICT_WRITE_OR_NET_RULE.pattern.exec(cmd)
  if (strictMatch) {
    return {
      level: "WARN",
      ruleId: STRICT_WRITE_OR_NET_RULE.ruleId,
      reason: STRICT_WRITE_OR_NET_RULE.reason,
      matched: strictMatch[0].trim(),
    }
  }
  return base
}

export function getGuardMode(workspaceRoot?: string): GuardMode {
  const root = normalizeRoot(workspaceRoot)
  if (root) {
    try {
      const file = guardConfigPath(root)
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { mode?: string }
        if (parsed.mode === "ON" || parsed.mode === "STRICT" || parsed.mode === "OFF") {
          memoryModes.set(root, parsed.mode)
          return parsed.mode
        }
      }
    } catch {
      // Fall back to in-memory mode if config file cannot be read.
    }
    return memoryModes.get(root) ?? "ON"
  }
  return fallbackMode
}

export function setGuardMode(mode: GuardMode, workspaceRoot?: string): GuardMode {
  const root = normalizeRoot(workspaceRoot)
  if (!root) {
    fallbackMode = mode
  } else {
    memoryModes.set(root, mode)
    try {
      const dir = path.join(root, ".mitsucode")
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(guardConfigPath(root), `${JSON.stringify({ mode }, null, 2)}\n`, "utf8")
    } catch {
      // Keep in-memory state even if disk persistence fails.
    }
  }
  for (const listener of listeners) listener()
  return mode
}

export function subscribeGuardMode(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function formatGuardBlocked(evaluation: GuardEvaluation): string {
  return `[MitsuCode GUARD BLOCKED] Rule: ${evaluation.ruleId} — ${evaluation.reason}. Command was not executed.`
}

function redactCommandSecrets(command: string): string {
  return command
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{16,}|gsk_[A-Za-z0-9]{16,})\b/g, "[REDACTED]")
    .replace(/\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD)=)([^\s;|&'"]+)/gi, "$1[REDACTED]")
}

export function logGuardEvent(
  workspaceRoot: string,
  entry: {
    readonly mode: GuardMode
    readonly level: "WARN" | "DANGER"
    readonly ruleId: string
    readonly reason: string
    readonly matched: string
    readonly command: string
    readonly outcome: "BLOCKED" | "WARN_PROMPT"
  },
): void {
  try {
    const root = path.resolve(workspaceRoot)
    const dir = path.join(root, ".mitsucode")
    fs.mkdirSync(dir, { recursive: true })
    const logPath = path.join(dir, "guard.log")
    const timestamp = new Date().toISOString()
    const sanitizedCommand = redactCommandSecrets(entry.command.replace(/\s+/g, " ").trim())
    const line = `[${timestamp}] [${entry.outcome}] mode=${entry.mode} level=${entry.level} rule=${entry.ruleId} matched=${JSON.stringify(entry.matched)} reason=${JSON.stringify(entry.reason)} cmd=${JSON.stringify(sanitizedCommand)}\n`
    fs.appendFileSync(logPath, line, "utf8")
  } catch {
    // Logging must never crash tool execution.
  }
}
