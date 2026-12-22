import crypto from "crypto"
import fs from "fs"
import path from "path"

export type FindingSeverity = "CRITICAL" | "HIGH" | "MEDIUM" | "LOW"
export type FindingStatus = "OPEN" | "FIXED" | "IGNORED"
export type FindingSource = "static" | "deps" | "docker" | "probe" | "sec-audit" | "asset" | "web" | "tool"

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
  readonly reproCommand?: string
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

export const MAX_SCAN_FILE_BYTES = 512 * 1024

const IGNORED_DIRS = new Set([
  "node_modules",
  ".mitsucode",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  "coverage",
  "target",
  "__pycache__",
  ".venv",
  "venv",
])
const IGNORED_FILES = new Set(["package-lock.json", "bun.lock", "bun.lockb", "yarn.lock", "pnpm-lock.yaml"])
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i
const ENV_FILE_RE = /(?:^|\/)\.env(?:\.[^/]+)?$/i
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
    ruleId: "SECRET_OPENROUTER_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded OpenRouter API key",
    description: "An OpenRouter API key (sk-or-v1-...) is hardcoded in source code.",
    recommendation: "Revoke the key in OpenRouter settings and load OPENROUTER_API_KEY from environment variables.",
    pattern: /\bsk-or-v1-[A-Za-z0-9]{20,}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_OPENAI_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded OpenAI / API secret key",
    description: "An API key matching the sk-... format is hardcoded in source code.",
    recommendation: "Revoke the exposed key immediately and load it from environment variables or a secret manager.",
    pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
    exclude: /\bsk-or-v1-[A-Za-z0-9]{20,}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_GITHUB_TOKEN",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded GitHub token",
    description: "A GitHub personal access or OAuth token (ghp_/gho_/ghs_/ghu_/github_pat_) is committed in source code.",
    recommendation: "Revoke the token in GitHub settings and inject it via runtime environment secrets.",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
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
    description: "An AWS Access Key ID (AKIA.../ASIA...) is hardcoded in source code.",
    recommendation: "Rotate the IAM credentials and use IAM roles or environment-injected credentials.",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    secret: true,
  },
  {
    ruleId: "SECRET_AWS_SECRET_KEY",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded AWS Secret Access Key",
    description: "An AWS_SECRET_ACCESS_KEY literal value is hardcoded in source code.",
    recommendation: "Rotate the IAM secret key and load it from IAM roles or runtime environment variables.",
    pattern: /\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*["'`]?(?!process\.env)(?!(?:your[_-]|changeme|example|placeholder|dummy|test|xxx|\*{3,}))[A-Za-z0-9/+=]{30,}["'`]?/,
    secret: true,
  },
  {
    ruleId: "SECRET_TELEGRAM_BOT_TOKEN",
    severity: "CRITICAL",
    category: "A02:2021 Cryptographic Failures / Secret Leak",
    title: "Hardcoded Telegram Bot token",
    description: "A Telegram Bot API token (<id>:AA...) is hardcoded in source code.",
    recommendation: "Revoke the token via @BotFather and inject TELEGRAM_BOT_TOKEN via environment variables.",
    pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/,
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
      /(?:`[^`]*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^`]*\$\{[^}]+\}[^`]*`|["'][^"']*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"']*["']\s*\+\s*[A-Za-z_$][\w$.]*|f["'][^"']*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"']*\{[^}]+\}[^"']*["']|["'][^"']*\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b[^"']*(?:%s|\{\})[^"']*["']\s*(?:%|\.format\s*\())/i,
  },
  {
    ruleId: "NOSQL_INJECTION",
    severity: "HIGH",
    category: "A03:2021 Injection (NoSQL)",
    title: "Potential NoSQL Injection ($where or unvalidated request object in query)",
    description: "Passing raw request objects or $where expressions directly into NoSQL queries allows operator injection.",
    recommendation: "Validate and cast query fields explicitly (e.g. String(req.body.email)) and avoid $where.",
    pattern:
      /(?:\.\$where\b|["']\$where["']\s*:|\.(?:find|findOne|findOneAndUpdate|deleteMany|updateMany|aggregate)\s*\(\s*(?:req\.(?:body|query|params)|\{[^}]*\$regex[^}]*req\.(?:body|query|params)))/,
  },
  {
    ruleId: "COMMAND_INJECTION",
    severity: "CRITICAL",
    category: "A03:2021 Injection",
    title: "Potential Command Injection in shell execution",
    description: "Shell execution API (exec/execSync/spawn shell:true/os.system/subprocess shell=True) receives dynamic or shell-evaluated input.",
    recommendation:
      "Use execFile/spawn with an explicit argument array (shell: false) and validate/allowlist user inputs.",
    pattern:
      /(?:\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{[^}]+\}|[^"'`\s)][^)]*\+|[^"'`\s)][^,)]*)|\b(?:spawn|spawnSync|execFile|execFileSync)\s*\([^)]*shell\s*:\s*true|\bos\.system\s*\(\s*(?:f["']|[^"'`\s)][^)]*)|\bsubprocess\.(?:run|Popen|call|check_output)\s*\([^)]*shell\s*=\s*True)/,
  },
  {
    ruleId: "CODE_INJECTION_EVAL",
    severity: "HIGH",
    category: "A03:2021 Injection",
    title: "Dynamic code execution via eval() or new Function()",
    description: "eval() and new Function() execute arbitrary strings as code and create severe RCE/XSS risks.",
    recommendation: "Replace dynamic code evaluation with structured parsers (e.g. JSON.parse) or explicit dispatch maps.",
    pattern: /(?<![.\w])(?:eval\s*\(|new\s+Function\s*\()/,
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
    ruleId: "DANGEROUS_PERMISSIONS",
    severity: "MEDIUM",
    category: "A05:2021 Security Misconfiguration",
    title: "Overly permissive world-writable file permissions (0777 / chmod 777)",
    description: "Granting world-writable permissions (0o777 / chmod 777) allows any local user to tamper with files or scripts.",
    recommendation: "Use least-privilege permissions such as 0o600 for secrets/configs, 0o644 for files, or 0o755 for executables.",
    pattern: /(?:\bchmod(?:Sync)?\s*\([^)]*(?:0o?777|["'`]0?777["'`])|\bchmod\s+(?:-R\s+)?0?777\b)/,
  },
  {
    ruleId: "PATH_TRAVERSAL_USER_INPUT",
    severity: "HIGH",
    category: "A01:2021 Broken Access Control",
    title: "Potential Path Traversal from request/user input",
    description: "User-controlled request data flows directly into a filesystem path or open() operation without normalization.",
    recommendation: "Resolve the path against a fixed base directory, check startsWith(baseDir), and reject '..' traversal.",
    pattern:
      /(?:\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|sendFile|unlink|unlinkSync|join|resolve)\s*\([^)]*(?:req\.(?:params|query|body)|request\.(?:args|form|json)|ctx\.req\.(?:param|query))|\bopen\s*\([^)]*(?:request\.(?:args|form|json)|user_?path|filename\s*\+))/,
    exclude: /\b(?:path\.basename|os\.path\.basename|sanitizePath|safeResolve)\b/,
  },
  {
    ruleId: "SSRF_UNVALIDATED_URL",
    severity: "HIGH",
    category: "A10:2021 Server-Side Request Forgery (SSRF)",
    title: "Potential SSRF via unvalidated request URL in outbound HTTP call",
    description: "An outbound HTTP client (fetch/axios/requests/urllib) receives a URL derived directly from request input.",
    recommendation: "Validate URL protocol (http/https only), enforce an explicit host allowlist, and block private/loopback/metadata IPs.",
    pattern:
      /\b(?:fetch|axios(?:\.(?:get|post|put|delete|request))?|requests\.(?:get|post|put|delete|request)|urllib\.request\.urlopen|http\.get|https\.get)\s*\(\s*(?:req\.(?:query|body|params)|request\.(?:args|form|json)|ctx\.req\.(?:query|param)|`[^`]*\$\{[^}]*req\.(?:query|body|params))/,
  },
  {
    ruleId: "UNSAFE_DESERIALIZATION",
    severity: "CRITICAL",
    category: "A08:2021 Software & Data Integrity Failures",
    title: "Unsafe deserialization (pickle.loads / yaml.load without SafeLoader)",
    description: "Deserializing untrusted data with pickle, marshal, or yaml.load() without SafeLoader enables arbitrary code execution.",
    recommendation: "Use JSON or `yaml.safe_load()` / `yaml.load(..., Loader=yaml.SafeLoader)` instead of unsafe deserializers.",
    pattern:
      /(?:\b(?:c?pickle|marshal)\.loads?\s*\(|\byaml\.load\s*\((?![^)]*(?:SafeLoader|CSafeLoader|BaseLoader))|\bnode-serialize\b|\bunserialize\s*\()/,
  },
  {
    ruleId: "WEAK_CIPHER_DEPRECATED",
    severity: "HIGH",
    category: "A02:2021 Cryptographic Failures",
    title: "Deprecated or weak cipher algorithm (createCipher / DES / RC4 / ECB)",
    description: "Legacy ciphers (createCipher, DES, RC4, AES-ECB) lack authentication or use weak key derivation.",
    recommendation: "Use authenticated encryption such as AES-256-GCM (`createCipheriv` with random IV) or ChaCha20-Poly1305.",
    pattern:
      /(?:\bcreateCipher\s*\(|\bcreateCipheriv\s*\(\s*["'`](?:des|rc4|aes-\d+-ecb)["'`])/i,
  },
]

const ENTROPY_SUSPICIOUS_ASSIGN_RE =
  /\b([A-Za-z0-9_]*(?:secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?key|password|passwd|dsn|credential|webhook|bearer)[A-Za-z0-9_]*)\s*[:=]\s*["'`]([^"'`\s]{16,160})["'`]/i
const ENTROPY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ENTROPY_PURE_HEX_HASH_RE = /^(?:sha(?:1|256|384|512)[-:]?)?[0-9a-f]{32,128}$/i
const ENTROPY_PLACEHOLDER_RE =
  /(?:changeme|example|placeholder|dummy|sample|your[_-]|test[_-]?|fake[_-]?|mock[_-]?|xxxx|\*{3,}|replace[_-]?me|insert[_-]?here|process\.env|os\.environ|\$\{[^}]+\}|\{\{[^}]+\}\})/i
const ENTROPY_PATH_OR_SAFE_URL_RE = /^(?:\/[\w./-]+|https?:\/\/[^:@\s]+\/[\w./-]*)$/i

export function computeShannonEntropy(value: string): number {
  if (!value) return 0
  const freq = new Map<string, number>()
  for (const ch of value) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1)
  }
  let entropy = 0
  const len = value.length
  for (const count of freq.values()) {
    const p = count / len
    entropy -= p * Math.log2(p)
  }
  return entropy
}

function isLikelyFalsePositiveEntropyValue(val: string): boolean {
  if (ENTROPY_UUID_RE.test(val)) return true
  if (ENTROPY_PURE_HEX_HASH_RE.test(val)) return true
  if (ENTROPY_PLACEHOLDER_RE.test(val)) return true
  if (ENTROPY_PATH_OR_SAFE_URL_RE.test(val)) return true
  return false
}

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

export interface GitignoreRule {
  readonly negated: boolean
  readonly dirOnly: boolean
  readonly anchored: boolean
  readonly hasSlash: boolean
  readonly regex: RegExp
  readonly dirChildRegex: RegExp
}

export interface GitignoreMatcher {
  readonly rules: readonly GitignoreRule[]
  readonly isIgnored: (relativePosixPath: string, isDirectory?: boolean) => boolean
}

function globSegmentToRegex(pattern: string): string {
  let out = ""
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?"
          i += 2
        } else {
          out += ".*"
          i += 1
        }
      } else {
        out += "[^/]*"
      }
    } else if (ch === "?") {
      out += "[^/]"
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
  }
  return out
}

export function compileGitignore(content: string): GitignoreMatcher {
  const rules: GitignoreRule[] = []
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    let pattern = trimmed
    let negated = false
    if (pattern.startsWith("!")) {
      negated = true
      pattern = pattern.slice(1)
    }
    if (!pattern) continue
    let dirOnly = false
    if (pattern.endsWith("/")) {
      dirOnly = true
      pattern = pattern.slice(0, -1)
    }
    let anchored = false
    if (pattern.startsWith("/")) {
      anchored = true
      pattern = pattern.slice(1)
    }
    if (!pattern) continue
    const hasSlash = pattern.includes("/")
    const body = globSegmentToRegex(pattern)
    const regex =
      anchored || hasSlash
        ? new RegExp(`^${body}(?:/.*)?$`)
        : new RegExp(`(?:^|/)${body}(?:/.*)?$`)
    const dirChildRegex =
      anchored || hasSlash ? new RegExp(`^${body}/`) : new RegExp(`(?:^|/)${body}/`)
    rules.push({ negated, dirOnly, anchored, hasSlash, regex, dirChildRegex })
  }

  return {
    rules,
    isIgnored(relativePosixPath: string, isDirectory = false): boolean {
      const normalized = toPosixPath(relativePosixPath).replace(/^\.\//, "").replace(/\/$/, "")
      if (!normalized) return false
      let ignored = false
      for (const rule of rules) {
        const matched = rule.dirOnly && !isDirectory ? rule.dirChildRegex.test(normalized) : rule.regex.test(normalized)
        if (!matched) continue
        ignored = !rule.negated
      }
      return ignored
    },
  }
}

export function loadGitignoreMatcher(workspaceRoot: string): GitignoreMatcher {
  const root = path.resolve(workspaceRoot)
  const gitignorePath = path.join(root, ".gitignore")
  try {
    if (fs.existsSync(gitignorePath)) {
      return compileGitignore(fs.readFileSync(gitignorePath, "utf8"))
    }
  } catch {
    // Ignore unreadable .gitignore
  }
  return compileGitignore("")
}

export function isEnvSecretFile(filePath: string): boolean {
  const posix = toPosixPath(filePath).replace(/^\.\//, "")
  if (SAFE_ENV_TEMPLATE_RE.test(posix)) return false
  return ENV_FILE_RE.test(posix)
}

export function isSafeEnvTemplate(filePath: string): boolean {
  const posix = toPosixPath(filePath).replace(/^\.\//, "")
  return SAFE_ENV_TEMPLATE_RE.test(posix)
}

export function maskSecret(line: string): string {
  let masked = line
  masked = masked.replace(/\b(sk-or-v1-)[A-Za-z0-9]{20,}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(sk-(?:proj-)?)[A-Za-z0-9_-]{20,}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(AIza)[0-9A-Za-z_-]{35}\b/g, "$1***REDACTED***")
  masked = masked.replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "$1***REDACTED***")
  masked = masked.replace(
    /(\bAWS_SECRET_ACCESS_KEY\s*[:=]\s*["'`]?)([A-Za-z0-9/+=]{30,})(["'`]?)/g,
    "$1***REDACTED***$3",
  )
  masked = masked.replace(/\b(\d{8,10}:AA)[A-Za-z0-9_-]{30,}\b/g, "$1***REDACTED***")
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

export interface ScanOptions {
  readonly now?: string
  readonly committedEnv?: boolean
}

export function scanContent(filePath: string, content: string, nowOrOptions?: string | ScanOptions): Finding[] {
  const options: ScanOptions =
    typeof nowOrOptions === "string" ? { now: nowOrOptions } : (nowOrOptions ?? {})
  const now = options.now ?? new Date().toISOString()
  const normalizedFile = toPosixPath(filePath).replace(/^\.\//, "")
  if (shouldIgnoreFile(normalizedFile, content)) return []

  // Never generate false-positive noise on .env.example / .env.sample / .env.template
  if (isSafeEnvTemplate(normalizedFile)) return []

  const markdown = isMarkdownFile(normalizedFile)
  const rules = markdown ? SECRET_RULES : [...SECRET_RULES, ...CODE_RULES]
  const lines = content.split(/\r?\n/)
  const findings: Finding[] = []
  const seen = new Set<string>()

  // Detect committed / exposed .env files containing real values
  if (isEnvSecretFile(normalizedFile)) {
    const secretEnvLineIdx = lines.findIndex((line) => {
      const t = line.trim()
      if (!t || t.startsWith("#")) return false
      const m = /^([A-Z0-9_]{3,})\s*=\s*(.+)$/.exec(t)
      if (!m) return false
      const val = m[2]!.trim().replace(/^["']|["']$/g, "")
      if (!val || /^(?:your[_-]|changeme|example|placeholder|dummy|xxx|\*{3,}|<.*>)$/i.test(val)) return false
      return true
    })
    if (options.committedEnv || secretEnvLineIdx !== -1) {
      const lineIdx = secretEnvLineIdx === -1 ? 0 : secretEnvLineIdx
      const raw = (lines[lineIdx] ?? "").trim()
      const maskedEnvLine = raw.replace(/^([^=]+=).+$/, "$1***REDACTED***") || normalizedFile
      const ruleId = "COMMITTED_ENV_FILE"
      const id = createFindingId(normalizedFile, ruleId, maskedEnvLine)
      seen.add(id)
      findings.push({
        id,
        severity: "CRITICAL",
        category: "A02:2021 Cryptographic Failures / Secret Leak",
        ruleId,
        title: options.committedEnv ? "Committed .env file tracked in git" : "Exposed .env file with secret values",
        file: normalizedFile,
        lineStart: lineIdx + 1,
        lineEnd: lineIdx + 1,
        snippet: maskedEnvLine.slice(0, 200),
        description:
          "An environment file (.env) with credentials should never be committed or exposed inside the repository.",
        recommendation:
          "Add .env to .gitignore, remove it from git history/index (`git rm --cached .env`), rotate exposed secrets, and keep only .env.example.",
        status: "OPEN",
        source: "static",
        createdAt: now,
        updatedAt: now,
      })
    }
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx]!
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (/\bmitsu-ignore\b/i.test(rawLine)) continue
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

    let lineMatchedSecret = false
    for (const rule of rules) {
      if (!rule.pattern.test(rawLine)) continue
      if (rule.exclude?.test(rawLine)) continue
      if (rule.secret) lineMatchedSecret = true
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

    // Shannon entropy secret detector for high-entropy suspicious credential assignments
    if (!lineMatchedSecret) {
      const entropyMatch = ENTROPY_SUSPICIOUS_ASSIGN_RE.exec(rawLine)
      if (entropyMatch) {
        const keyName = entropyMatch[1]!
        const value = entropyMatch[2]!
        if (!isLikelyFalsePositiveEntropyValue(value)) {
          const entropy = computeShannonEntropy(value)
          const minEntropy = value.length >= 20 ? 3.7 : 4.0
          if (entropy >= minEntropy) {
            const maskedSnippet = trimmed.replace(value, `${value.slice(0, 4)}***REDACTED***`).slice(0, 200)
            const ruleId = "SECRET_HIGH_ENTROPY"
            const id = createFindingId(normalizedFile, ruleId, `${keyName}::${maskedSnippet}`)
            if (!seen.has(id)) {
              seen.add(id)
              findings.push({
                id,
                severity: "CRITICAL",
                category: "A02:2021 Cryptographic Failures / High-Entropy Secret",
                ruleId,
                title: `High-entropy secret literal assigned to ${keyName} (H=${entropy.toFixed(2)})`,
                file: normalizedFile,
                lineStart: idx + 1,
                lineEnd: idx + 1,
                snippet: maskedSnippet,
                description: `Suspicious assignment to \`${keyName}\` has high Shannon entropy (${entropy.toFixed(2)} bits/char), strongly indicating a real hardcoded credential or DSN.`,
                recommendation: "Rotate the secret immediately and load it from environment variables or a secret manager.",
                status: "OPEN",
                source: "static",
                createdAt: now,
                updatedAt: now,
              })
            }
          }
        }
      }
    }
  }

  // Multi-line check: CORS wildcard origin "*" together with credentials: true.
  if (!markdown) {
    const originIdx = lines.findIndex(
      (line) =>
        !/\bmitsu-ignore\b/i.test(line) &&
        (/\borigin\s*:\s*["'`]\*["'`]/.test(line) ||
          /Access-Control-Allow-Origin["'`]?\s*[:,]\s*["'`]\*["'`]/i.test(line)),
    )
    const credIdx = lines.findIndex(
      (line) =>
        !/\bmitsu-ignore\b/i.test(line) &&
        (/\bcredentials\s*:\s*true\b/.test(line) ||
          /Access-Control-Allow-Credentials["'`]?\s*[:,]\s*["'`]?true["'`]?/i.test(line)),
    )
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

export interface FileScanOptions {
  readonly gitignore?: GitignoreMatcher
  readonly maxFileSizeBytes?: number
  readonly committedEnvFiles?: ReadonlySet<string>
}

export function scanFile(workspaceRoot: string, filePath: string, options?: FileScanOptions): Finding[] {
  const root = path.resolve(workspaceRoot)
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath)
  const rel = toPosixPath(path.relative(root, abs)).replace(/^\.\//, "")
  if (shouldIgnoreFile(rel)) return []
  const isCommittedEnv = options?.committedEnvFiles?.has(rel) === true
  if (!isCommittedEnv && options?.gitignore?.isIgnored(rel, false)) return []
  const maxBytes = options?.maxFileSizeBytes ?? MAX_SCAN_FILE_BYTES
  try {
    const stat = fs.statSync(abs)
    if (!stat.isFile() || stat.size > maxBytes) return []
    const content = fs.readFileSync(abs, "utf8")
    return scanContent(rel, content, { committedEnv: isCommittedEnv })
  } catch {
    return []
  }
}

export function scanFiles(
  workspaceRoot: string,
  filePaths: readonly string[],
  options?: FileScanOptions,
): Finding[] {
  const results: Finding[] = []
  const resolvedOptions: FileScanOptions = {
    gitignore: options?.gitignore ?? loadGitignoreMatcher(workspaceRoot),
    maxFileSizeBytes: options?.maxFileSizeBytes ?? MAX_SCAN_FILE_BYTES,
    committedEnvFiles: options?.committedEnvFiles,
  }
  const unique = new Set(filePaths.map((p) => (path.isAbsolute(p) ? p : path.resolve(workspaceRoot, p))))
  for (const file of unique) {
    results.push(...scanFile(workspaceRoot, file, resolvedOptions))
  }
  return results
}
