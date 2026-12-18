import crypto from "crypto"
import fs from "fs"
import path from "path"

export type FindingSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW"
export type FindingStatus = "OPEN" | "FIXED" | "IGNORED"
export type FindingSource = "static" | "sec-audit"

export interface Finding {
  readonly id: string
  readonly severity: FindingSeverity
  readonly category: string
  readonly ruleId: string
  readonly title: string
  readonly file: string
  readonly lineStart: number
  readonly lineEnd: number
  readonly snippet: string
  readonly description: string
  readonly recommendation: string
  status: FindingStatus
  readonly source: FindingSource
  readonly createdAt: string
  updatedAt: string
}

interface StaticRule {
  readonly ruleId: string
  readonly severity: FindingSeverity
  readonly category: string
  readonly title: string
  readonly description: string
  readonly recommendation: string
  readonly pattern: RegExp
  readonly secret?: boolean
  readonly exclude?: RegExp
}

const IGNORED_DIRS = new Set(["node_modules", ".mitsucode", ".git", "dist", "build", ".next", "coverage"])
const IGNORED_FILES = new Set(["package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"])
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".ttf",
  ".otf",
  ".woff",
  ".woff2",
  ".mp3",
  ".mp4",
  ".mov",
  ".avi",
  ".sqlite",
  ".db",
])

const SECRET_RULES: readonly StaticRule[] = [
  {
    ruleId: "SECRET_OPENAI_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded OpenAI / API secret key",
    description: "An API key matching the sk-... format is hardcoded in source code.",
    recommendation: "Revoke the exposed key immediately and load it from environment variables or a secret manager.",
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_GITHUB_TOKEN",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded GitHub token",
    description: "A GitHub personal access or OAuth token (ghp_/gho_/ghs_/ghu_) is committed in source code.",
    recommendation: "Revoke the token in GitHub settings and inject it via runtime environment secrets.",
    pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_GOOGLE_API_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded Google API key",
    description: "A Google API key (AIza...) is hardcoded in source code.",
    recommendation: "Restrict or rotate the key in Google Cloud Console and move it to environment configuration.",
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_AWS_ACCESS_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded AWS Access Key ID",
    description: "An AWS Access Key ID (AKIA...) is hardcoded in source code.",
    recommendation: "Rotate the IAM credentials and use IAM roles or environment-injected credentials.",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_PRIVATE_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded Private Key block",
    description: "A PEM-encoded private key header was detected directly in source code.",
    recommendation: "Remove the private key from the repository, rotate the key pair, and load it from secure storage.",
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
    secret: true,
  },
  {
    ruleId: "SECRET_HARDCODED_CREDENTIAL",
    severity: "CRITICAL",
    category: "A07:2021 Identification & Authentication Failures",
    title: "Hardcoded secret, JWT_SECRET, password, or bot token",
    description: "A sensitive credential (JWT secret, password, or bot token) is assigned a literal value in code.",
    recommendation: "Move the secret into environment variables (e.g. process.env) and never commit real credentials.",
    pattern:
      /\b(?:JWT_SECRET|API_SECRET|APP_SECRET|BOT_TOKEN|TELEGRAM_TOKEN|DISCORD_TOKEN|AUTH_SECRET|SECRET_KEY|DB_PASSWORD|ADMIN_PASSWORD|password)\s*[:=]\s*["'`](?!process\.env)(?!(?:your[_-]|changeme|example|placeholder|dummy|test|xxx|\*{3,}))[^"'`\s]{6,}["'`]/i,
    secret: true,
  },
]

const CODE_RULES: readonly StaticRule[] = [
  {
    ruleId: "SQL_INJECTION",
    severity: "CRITICAL",
    category: "A03:2021 Injection",
    title: "Potential SQL Injection via string interpolation/concatenation",
    description: "Dynamic variables are interpolated or concatenated directly into an SQL query string.",
    recommendation: "Use parameterized queries / prepared statements (e.g. $1, ?, or ORM query builders).",
    pattern:
      /(?:`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^`]*\$\{[^}]+\}[^`]*`|["'][^"']*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"']*["']\s*\+\s*[A-Za-z_$][\w$.]*|f["'][^"']*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"']*\{[^}]+\}[^"']*["'])/i,
  },
  {
    ruleId: "COMMAND_INJECTION",
    severity: "CRITICAL",
    category: "A03:2021 Injection",
    title: "Potential Command Injection in shell execution",
    description: "Shell execution API (exec/execSync/os.system/subprocess shell=True) receives a dynamic string.",
    recommendation:
      "Use execFile/spawn with an explicit argument array (shell: false) and validate/allowlist user inputs.",
    pattern:
      /(?:\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{[^}]+\}|[^"'`\s)][^)]*\+|[^"'`\s)][^,)]*)|\bos\.system\s*\(\s*(?:f["']|[^"'`\s)][^)]*)|\bsubprocess\.(?:run|Popen|call|check_output)\s*\([^)]*shell\s*=\s*True)/,
  },
  {
    ruleId: "CODE_INJECTION_EVAL",
    severity: "HIGH",
    category: "A03:2021 Injection",
    title: "Dynamic code execution via eval() or new Function()",
    description: "eval() and new Function() execute arbitrary strings as code and create severe RCE/XSS risks.",
    recommendation: "Replace dynamic code evaluation with structured parsers (e.g. JSON.parse) or explicit dispatch maps.",
    pattern: /\b(?:eval\s*\(|new\s+Function\s*\()/,
  },
  {
    ruleId: "XSS_UNSAFE_HTML",
    severity: "HIGH",
    category: "A03:2021 Injection (XSS)",
    title: "Unsafe HTML injection sink (innerHTML / dangerouslySetInnerHTML)",
    description: "Directly assigning raw HTML can lead to Cross-Site Scripting (XSS) if untrusted data reaches the sink.",
    recommendation: "Use textContent/safe JSX text rendering or sanitize HTML with DOMPurify before rendering.",
    pattern: /(?:\bdangerouslySetInnerHTML\b|\.innerHTML\s*=)/,
  },
  {
    ruleId: "WEAK_PASSWORD_HASH",
    severity: "HIGH",
    category: "A02:2021 Cryptographic Failures",
    title: "Weak hash algorithm (MD5/SHA1) used for sensitive data",
    description: "MD5 and SHA1 are cryptographically broken and unsuitable for password hashing or security tokens.",
    recommendation: "Use Argon2id, bcrypt, or scrypt for passwords, and SHA-256/SHA-512 for integrity digests.",
    pattern:
      /(?:createHash\s*\(\s*["'`](?:md5|sha1)["'`]\s*\)|hashlib\.(?:md5|sha1)\s*\()[^\n]*(?:pass|pwd|secret|token|auth|user)?/i,
  },
  {
    ruleId: "INSECURE_RANDOM_TOKEN",
    severity: "MEDIUM",
    category: "A02:2021 Cryptographic Failures",
    title: "Non-cryptographic Math.random() used for security value",
    description: "Math.random() is predictable and must not be used to generate tokens, secrets, nonces, or session IDs.",
    recommendation: "Use crypto.randomBytes(), crypto.randomUUID(), or Web Crypto getRandomValues().",
    pattern: /\b(?:token|secret|key|session|nonce|csrf|salt|otp|password|auth)[^\n]*Math\.random\s*\(|Math\.random\s*\([^\n]*(?:token|secret|key|session|nonce|csrf|salt|otp|password|auth)/i,
  },
  {
    ruleId: "TLS_VERIFICATION_DISABLED",
    severity: "HIGH",
    category: "A05:2021 Security Misconfiguration",
    title: "TLS certificate verification disabled",
    description: "Disabling TLS verification exposes connections to Man-in-the-Middle (MitM) attacks.",
    recommendation: "Remove rejectUnauthorized: false / verify=False and configure proper CA certificates instead.",
    pattern: /(?:rejectUnauthorized\s*:\s*false|\bverify\s*=\s*False\b|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0)/,
  },
  {
    ruleId: "PATH_TRAVERSAL_USER_INPUT",
    severity: "HIGH",
    category: "A01:2021 Broken Access Control",
    title: "Potential Path Traversal from request input",
    description: "User-controlled request data (req.params/query/body) flows directly into a filesystem path operation.",
    recommendation: "Resolve the path against a fixed base directory, validate containment, and reject '..' traversal.",
    pattern:
      /\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|sendFile|unlink|unlinkSync|join|resolve)\s*\([^)]*req\.(?:params|query|body)\b/,
  },
]

export function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/")
}

export function shouldIgnoreFile(filePath: string, content?: string): boolean {
  const posix = toPosixPath(filePath).replace(/^\.\//, "")
  const segments = posix.split("/")
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) return true
  const base = path.posix.basename(posix)
  if (IGNORED_FILES.has(base)) return true
  const ext = path.posix.extname(base).toLowerCase()
  if (BINARY_EXTENSIONS.has(ext)) return true
  if (content !== undefined && content.includes("\0")) return true
  return false
}

export function isMarkdownFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase()
  return ext === ".md" || ext === ".mdx"
}

export function maskSecret(line: string): string {
  let masked = line
  masked = masked.replace(/\b(sk-(?:proj-)?)[A-Za-z0-9_-]{20,}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(gh[pousr]_)[A-Za-z0-9]{20,}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(AIza)[0-9A-Za-z_-]{35}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(AKIA)[0-9A-Z]{16}\b/g, "$1***REDACTED***")
  masked = masked.replace(
    /-----BEGIN ((?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY)-----/g,
    "-----BEGIN $1 [REDACTED]-----",
  )
  masked = masked.replace(
    /(\b(?:JWT_SECRET|API_SECRET|APP_SECRET|BOT_TOKEN|TELEGRAM_TOKEN|DISCORD_TOKEN|AUTH_SECRET|SECRET_KEY|DB_PASSWORD|ADMIN_PASSWORD|password)\s*[:=]\s*["'`])([^"'`]+)(["'`])/gi,
    "$1***REDACTED***$3",
  )
  return masked
}

export function createFindingId(file: string, ruleId: string, normalizedLine: string): string {
  const canonical = `${toPosixPath(file)}::${ruleId}::${normalizedLine.trim().replace(/\s+/g, " ")}`
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12)
}

export function scanContent(filePath: string, content: string, now = new Date().toISOString()): Finding[] {
  const normalizedFile = toPosixPath(filePath).replace(/^\.\//, "")
  if (shouldIgnoreFile(normalizedFile, content)) return []

  const markdown = isMarkdownFile(normalizedFile)
  const rules = markdown ? SECRET_RULES : [...SECRET_RULES, ...CODE_RULES]
  const lines = content.split(/\r?\n/)
  const findings: Finding[] = []
  const seen = new Set<string>()

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (!markdown && (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*"))) {
      // Still scan comments for hardcoded secrets, skip code-pattern noise in comments.
      for (const rule of SECRET_RULES) {
        if (!rule.pattern.test(rawLine)) continue
        const snippet = maskSecret(trimmed)
        const id = createFindingId(normalizedFile, rule.ruleId, snippet)
        if (seen.has(id)) continue
        seen.add(id)
        findings.push({
          id,
          severity: rule.severity,
          category: rule.category,
          ruleId: rule.ruleId,
          title: rule.title,
          file: normalizedFile,
          lineStart: idx + 1,
          lineEnd: idx + 1,
          snippet,
          description: rule.description,
          recommendation: rule.recommendation,
          status: "OPEN",
          source: "static",
          createdAt: now,
          updatedAt: now,
        })
      }
      continue
    }

    for (const rule of rules) {
      if (!rule.pattern.test(rawLine)) continue
      if (rule.exclude?.test(rawLine)) continue
      const snippet = rule.secret ? maskSecret(trimmed) : trimmed.slice(0, 200)
      const id = createFindingId(normalizedFile, rule.ruleId, snippet)
      if (seen.has(id)) continue
      seen.add(id)
      findings.push({
        id,
        severity: rule.severity,
        category: rule.category,
        ruleId: rule.ruleId,
        title: rule.title,
        file: normalizedFile,
        lineStart: idx + 1,
        lineEnd: idx + 1,
        snippet,
        description: rule.description,
        recommendation: rule.recommendation,
        status: "OPEN",
        source: "static",
        createdAt: now,
        updatedAt: now,
      })
    }
  }

  // Multi-line check: CORS wildcard origin "*" together with credentials: true.
  if (!markdown) {
    const originIdx = lines.findIndex((line) => /\borigin\s*:\s*["'`]\*["'`]/.test(line))
    const credIdx = lines.findIndex((line) => /\bcredentials\s*:\s*true\b/.test(line))
    if (originIdx !== -1 && credIdx !== -1 && Math.abs(originIdx - credIdx) <= 10) {
      const start = Math.min(originIdx, credIdx)
      const end = Math.max(originIdx, credIdx)
      const snippet = lines
        .slice(start, end + 1)
        .map((l) => l.trim())
        .join(" ")
        .slice(0, 200)
      const ruleId = "CORS_WILDCARD_CREDENTIALS"
      const id = createFindingId(normalizedFile, ruleId, snippet)
      if (!seen.has(id)) {
        seen.add(id)
        findings.push({
          id,
          severity: "HIGH",
          category: "A05:2021 Security Misconfiguration",
          ruleId,
          title: 'CORS wildcard origin "*" with credentials: true',
          file: normalizedFile,
          lineStart: start + 1,
          lineEnd: end + 1,
          snippet,
          description: "Allowing wildcard CORS origin alongside credentials enables cross-origin credential theft.",
          recommendation: "Replace origin: '*' with an explicit allowlist of trusted origins.",
          status: "OPEN",
          source: "static",
          createdAt: now,
          updatedAt: now,
        })
      }
    }
  }

  return findings
}

export function scanFile(workspaceRoot: string, filePath: string): Finding[] {
  const root = path.resolve(workspaceRoot)
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath)
  const rel = toPosixPath(path.relative(root, abs))
  if (shouldIgnoreFile(rel)) return []
  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile() || stat.size > 1_000_000) return []
    const content = fs.readFileSync(abs, "utf8")
    return scanContent(rel, content)
  } catch {
    return []
  }
}

export function scanFiles(workspaceRoot: string, filePaths: readonly string[]): Finding[] {
  const results: Finding[] = []
  const unique = new Set(filePaths.map((p) => (path.isAbsolute(p) ? p : path.resolve(workspaceRoot, p))))
  for (const file of unique) {
    results.push(...scanFile(workspaceRoot, file))
  }
  return results
}
