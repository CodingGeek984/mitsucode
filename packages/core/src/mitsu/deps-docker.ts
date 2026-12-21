import crypto from "crypto"
import fs from "fs"
import path from "path"
import { getOpenSummary, mergeScanResults, type OpenFindingsSummary } from "./findings-store.js"
import {
  createFindingId,
  loadGitignoreMatcher,
  maskSecret,
  shouldIgnoreFile,
  toPosixPath,
  type Finding,
  type FindingSeverity,
} from "./scanner.js"

export const OSV_BATCH_URL = "https://api.osv.dev/v1/querybatch"
export const OSV_TIMEOUT_MS = 6_000
export const OSV_CACHE_TTL_MS = 60 * 60 * 1000 // 1 hour

export type PackageEcosystem = "npm" | "PyPI" | "Go"

export interface ParsedDependency {
  readonly ecosystem: PackageEcosystem
  readonly name: string
  readonly version: string
  readonly manifest: string
  readonly line: number
}

export interface OsvVulnerability {
  readonly id: string
  readonly aliases?: readonly string[]
  readonly summary?: string
  readonly details?: string
  readonly severity?: ReadonlyArray<{ readonly type?: string; readonly score?: string }>
  readonly database_specific?: { readonly severity?: string }
  readonly affected?: ReadonlyArray<{
    readonly ranges?: ReadonlyArray<{
      readonly events?: ReadonlyArray<{ readonly introduced?: string; readonly fixed?: string }>
    }>
  }>
}

export interface DepsAuditReport {
  readonly dependencies: readonly ParsedDependency[]
  readonly depFindings: readonly Finding[]
  readonly dockerFindings: readonly Finding[]
  readonly dockerFiles: readonly string[]
  readonly osvOffline: boolean
  readonly osvCached: boolean
  readonly summary: OpenFindingsSummary
  readonly message: string
}

interface OsvCacheFile {
  readonly key: string
  readonly cachedAt: number
  readonly results: ReadonlyArray<{ readonly vulns?: readonly OsvVulnerability[] }>
}

function cleanSemver(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "")
  if (!trimmed || /^(?:workspace:|file:|link:|git\+|https?:|catalog:|latest|\*)/i.test(trimmed)) return undefined
  const m = /(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)/.exec(trimmed)
  return m ? m[1] : undefined
}

export function parsePackageJsonDeps(filePath: string, content: string): ParsedDependency[] {
  const manifest = toPosixPath(filePath).replace(/^\.\//, "")
  const results: ParsedDependency[] = []
  try {
    const pkg = JSON.parse(content) as Record<string, unknown>
    const lines = content.split(/\r?\n/)
    const findLine = (name: string) => {
      const idx = lines.findIndex((l) => l.includes(`"${name}"`))
      return idx >= 0 ? idx + 1 : 1
    }
    for (const section of ["dependencies", "devDependencies"] as const) {
      const group = pkg[section]
      if (!group || typeof group !== "object") continue
      for (const [name, rawVer] of Object.entries(group as Record<string, unknown>)) {
        if (typeof rawVer !== "string") continue
        const version = cleanSemver(rawVer)
        if (!version) continue
        results.push({ ecosystem: "npm", name, version, manifest, line: findLine(name) })
      }
    }
  } catch {
    // Ignore malformed package.json
  }
  return results
}

export function parsePackageLockDeps(filePath: string, content: string): ParsedDependency[] {
  const manifest = toPosixPath(filePath).replace(/^\.\//, "")
  const seen = new Set<string>()
  const results: ParsedDependency[] = []
  try {
    const lock = JSON.parse(content) as Record<string, unknown>
    const add = (name: string, rawVer: unknown) => {
      if (typeof rawVer !== "string") return
      const version = cleanSemver(rawVer)
      if (!name || !version) return
      const key = `${name}@${version}`
      if (seen.has(key)) return
      seen.add(key)
      results.push({ ecosystem: "npm", name, version, manifest, line: 1 })
    }

    if (lock.packages && typeof lock.packages === "object") {
      for (const [pkgPath, entry] of Object.entries(lock.packages as Record<string, Record<string, unknown>>)) {
        if (!pkgPath || !entry || typeof entry !== "object") continue
        const marker = "node_modules/"
        const idx = pkgPath.lastIndexOf(marker)
        if (idx === -1) continue
        const name = pkgPath.slice(idx + marker.length)
        add(name, entry.version)
      }
    }
    if (results.length === 0 && lock.dependencies && typeof lock.dependencies === "object") {
      for (const [name, entry] of Object.entries(lock.dependencies as Record<string, Record<string, unknown>>)) {
        if (entry && typeof entry === "object") add(name, entry.version)
      }
    }
  } catch {
    // Ignore malformed package-lock.json
  }
  return results
}

export function parseBunLockDeps(filePath: string, content: string): ParsedDependency[] {
  const manifest = toPosixPath(filePath).replace(/^\.\//, "")
  const seen = new Set<string>()
  const results: ParsedDependency[] = []
  // Match `"packages": {` entries like `"lodash": ["lodash@4.17.21", ...]`
  const re = /"(@?[A-Za-z0-9._/-]+)@(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)"/g
  let m: RegExpExecArray | null
  while ((m = re.exec(content)) !== null) {
    const name = m[1]!
    const version = m[2]!
    if (!name || name.startsWith("http")) continue
    const key = `${name}@${version}`
    if (seen.has(key)) continue
    seen.add(key)
    results.push({ ecosystem: "npm", name, version, manifest, line: 1 })
    if (results.length >= 400) break
  }
  return results
}

export function parseRequirementsTxtDeps(filePath: string, content: string): ParsedDependency[] {
  const manifest = toPosixPath(filePath).replace(/^\.\//, "")
  const results: ParsedDependency[] = []
  const lines = content.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/#.*$/, "").trim()
    if (!line || line.startsWith("-")) continue
    const m = /^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(?:==|>=|~=|<=)\s*([0-9][A-Za-z0-9._+-]*)/.exec(line)
    if (!m) continue
    results.push({ ecosystem: "PyPI", name: m[1]!, version: m[2]!, manifest, line: i + 1 })
  }
  return results
}

export function parsePyprojectTomlDeps(filePath: string, content: string): ParsedDependency[] {
  const manifest = toPosixPath(filePath).replace(/^\.\//, "")
  const results: ParsedDependency[] = []
  const seen = new Set<string>()
  const lines = content.split(/\r?\n/)
  let inPoetryDeps = false

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (trimmed.startsWith("[")) {
      inPoetryDeps = /^\[tool\.poetry\.(?:dev-)?dependencies\]$/i.test(trimmed)
      continue
    }
    // PEP 621: "fastapi==0.109.0" or "requests>=2.31.0"
    const pep = /["']([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(?:==|>=|~=|<=)\s*([0-9][A-Za-z0-9._+-]*)["']/.exec(trimmed)
    if (pep) {
      const key = `${pep[1]!.toLowerCase()}@${pep[2]!}`
      if (!seen.has(key)) {
        seen.add(key)
        results.push({ ecosystem: "PyPI", name: pep[1]!, version: pep[2]!, manifest, line: i + 1 })
      }
      continue
    }
    // Poetry: requests = "^2.31.0"
    if (inPoetryDeps) {
      const poetry = /^([A-Za-z0-9_.-]+)\s*=\s*["'][\^~>=<]*([0-9][A-Za-z0-9._+-]*)["']/.exec(trimmed)
      if (poetry && poetry[1]!.toLowerCase() !== "python") {
        const key = `${poetry[1]!.toLowerCase()}@${poetry[2]!}`
        if (!seen.has(key)) {
          seen.add(key)
          results.push({ ecosystem: "PyPI", name: poetry[1]!, version: poetry[2]!, manifest, line: i + 1 })
        }
      }
    }
  }
  return results
}

export function parseGoModDeps(filePath: string, content: string): ParsedDependency[] {
  const manifest = toPosixPath(filePath).replace(/^\.\//, "")
  const results: ParsedDependency[] = []
  const lines = content.split(/\r?\n/)
  let inRequireBlock = false

  for (let i = 0; i < lines.length; i++) {
    const cleaned = lines[i]!.replace(/\/\/.*$/, "").trim()
    if (!cleaned) continue
    if (/^require\s*\($/.test(cleaned)) {
      inRequireBlock = true
      continue
    }
    if (inRequireBlock && cleaned === ")") {
      inRequireBlock = false
      continue
    }
    const lineToParse = cleaned.startsWith("require ") ? cleaned.slice("require ".length).trim() : inRequireBlock ? cleaned : ""
    if (!lineToParse) continue
    const m = /^([^\s]+)\s+(v[0-9][^\s]*)$/.exec(lineToParse)
    if (m) {
      results.push({ ecosystem: "Go", name: m[1]!, version: m[2]!, manifest, line: i + 1 })
    }
  }
  return results
}

export function collectProjectDependencies(workspaceRoot: string): {
  readonly dependencies: ParsedDependency[]
  readonly manifests: string[]
} {
  const root = path.resolve(workspaceRoot)
  const manifests: string[] = []
  const byKey = new Map<string, ParsedDependency>()

  const addAll = (items: readonly ParsedDependency[]) => {
    for (const item of items) {
      const key = `${item.ecosystem}::${item.name.toLowerCase()}@${item.version}`
      if (!byKey.has(key)) byKey.set(key, item)
    }
  }

  const readIfExists = (rel: string): string | undefined => {
    const abs = path.join(root, rel)
    if (!fs.existsSync(abs)) return undefined
    try {
      const stat = fs.statSync(abs)
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return undefined
      manifests.push(rel)
      return fs.readFileSync(abs, "utf8")
    } catch {
      return undefined
    }
  }

  // Prefer exact lockfile versions when available, plus package.json direct deps
  const pkgLock = readIfExists("package-lock.json")
  if (pkgLock) addAll(parsePackageLockDeps("package-lock.json", pkgLock))

  const bunLock = readIfExists("bun.lock")
  if (bunLock) addAll(parseBunLockDeps("bun.lock", bunLock))

  const pkgJson = readIfExists("package.json")
  if (pkgJson) addAll(parsePackageJsonDeps("package.json", pkgJson))

  const reqTxt = readIfExists("requirements.txt")
  if (reqTxt) addAll(parseRequirementsTxtDeps("requirements.txt", reqTxt))

  const pyproj = readIfExists("pyproject.toml")
  if (pyproj) addAll(parsePyprojectTomlDeps("pyproject.toml", pyproj))

  const goMod = readIfExists("go.mod")
  if (goMod) addAll(parseGoModDeps("go.mod", goMod))

  return { dependencies: Array.from(byKey.values()), manifests }
}

function classifyOsvSeverity(vuln: OsvVulnerability): FindingSeverity {
  const dbSev = vuln.database_specific?.severity?.toUpperCase()
  if (dbSev === "CRITICAL") return "CRITICAL"
  if (dbSev === "HIGH") return "HIGH"
  if (dbSev === "MODERATE" || dbSev === "MEDIUM") return "MEDIUM"
  if (dbSev === "LOW") return "LOW"

  const scoreStr = vuln.severity?.[0]?.score
  if (scoreStr) {
    const num = Number.parseFloat(scoreStr)
    if (Number.isFinite(num)) {
      if (num >= 9.0) return "CRITICAL"
      if (num >= 7.0) return "HIGH"
      if (num >= 4.0) return "MEDIUM"
      return "LOW"
    }
  }
  return "HIGH"
}

function extractFixedVersion(vuln: OsvVulnerability): string | undefined {
  for (const aff of vuln.affected ?? []) {
    for (const range of aff.ranges ?? []) {
      for (const evt of range.events ?? []) {
        if (evt.fixed) return evt.fixed
      }
    }
  }
  return undefined
}

function osvCachePath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsucode", "osv-cache.json")
}

function buildOsvCacheKey(deps: readonly ParsedDependency[]): string {
  const canonical = deps
    .map((d) => `${d.ecosystem}:${d.name}@${d.version}`)
    .sort()
    .join("\n")
  return crypto.createHash("sha256").update(canonical).digest("hex")
}

export async function queryOsvBatch(
  workspaceRoot: string,
  deps: readonly ParsedDependency[],
  options?: {
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
    readonly now?: number
    readonly bypassCache?: boolean
  },
): Promise<{
  readonly findings: Finding[]
  readonly offline: boolean
  readonly cached: boolean
}> {
  if (deps.length === 0) return { findings: [], offline: false, cached: false }

  const cappedDeps = deps.slice(0, 500)
  const nowMs = options?.now ?? Date.now()
  const cacheKey = buildOsvCacheKey(cappedDeps)
  const cacheFile = osvCachePath(workspaceRoot)

  let rawResults: ReadonlyArray<{ readonly vulns?: readonly OsvVulnerability[] }> | undefined
  let cached = false

  if (!options?.bypassCache && fs.existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as OsvCacheFile
      if (
        parsed.key === cacheKey &&
        typeof parsed.cachedAt === "number" &&
        nowMs - parsed.cachedAt < OSV_CACHE_TTL_MS &&
        Array.isArray(parsed.results)
      ) {
        rawResults = parsed.results
        cached = true
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  if (!rawResults) {
    const fetchFn = options?.fetchImpl ?? globalThis.fetch
    const timeoutMs = options?.timeoutMs ?? OSV_TIMEOUT_MS
    const body = JSON.stringify({
      queries: cappedDeps.map((dep) => ({
        version: dep.version,
        package: { name: dep.name, ecosystem: dep.ecosystem },
      })),
    })

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchFn(OSV_BATCH_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: controller.signal,
      })
      if (!res.ok) {
        return { findings: [], offline: true, cached: false }
      }
      const json = (await res.json()) as { results?: ReadonlyArray<{ readonly vulns?: readonly OsvVulnerability[] }> }
      rawResults = Array.isArray(json.results) ? json.results : []
      try {
        fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
        const payload: OsvCacheFile = { key: cacheKey, cachedAt: nowMs, results: rawResults }
        fs.writeFileSync(cacheFile, `${JSON.stringify(payload)}\n`, "utf8")
      } catch {
        // Ignore cache write errors
      }
    } catch {
      return { findings: [], offline: true, cached: false }
    } finally {
      clearTimeout(timer)
    }
  }

  const nowIso = new Date(nowMs).toISOString()
  const findings: Finding[] = []
  const seen = new Set<string>()

  for (let i = 0; i < cappedDeps.length; i++) {
    const dep = cappedDeps[i]!
    const entry = rawResults[i]
    for (const vuln of entry?.vulns ?? []) {
      const cve = vuln.aliases?.find((a) => /^CVE-/i.test(a)) ?? vuln.id
      const fixed = extractFixedVersion(vuln)
      const ruleId = `DEPS_${cve.replace(/[^A-Za-z0-9_-]/g, "_")}`
      const snippet = `${dep.name}@${dep.version} (${dep.ecosystem})${fixed ? ` → fix: ${fixed}` : ""}`
      const id = createFindingId(dep.manifest, ruleId, snippet)
      if (seen.has(id)) continue
      seen.add(id)

      findings.push({
        id,
        severity: classifyOsvSeverity(vuln),
        category: "A06:2021 Vulnerable & Outdated Components",
        ruleId,
        title: `${cve}: ${dep.name}@${dep.version}${vuln.summary ? ` — ${vuln.summary.slice(0, 90)}` : ""}`,
        file: dep.manifest,
        lineStart: dep.line,
        lineEnd: dep.line,
        snippet,
        description: vuln.summary || vuln.details?.slice(0, 220) || `Known vulnerability ${cve} affects ${dep.name}@${dep.version}.`,
        recommendation: fixed
          ? `Upgrade ${dep.name} from ${dep.version} to >= ${fixed} and regenerate your lockfile.`
          : `Check advisory ${cve} on osv.dev and upgrade or replace ${dep.name}.`,
        status: "OPEN",
        source: "deps",
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    }
  }

  return { findings, offline: false, cached }
}

const DOCKERFILE_NAME_RE = /^(?:Dockerfile(?:\.[A-Za-z0-9_-]+)?|[A-Za-z0-9_-]+\.dockerfile)$/i
const COMPOSE_NAME_RE = /^(?:docker-)?compose(?:\.[A-Za-z0-9_-]+)?\.ya?ml$/i

const DOCKER_SECRET_KEY_RE =
  /\b(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH_SECRET|JWT_SECRET|DB_PASS(?:WORD)?|POSTGRES_PASSWORD|MYSQL_ROOT_PASSWORD|REDIS_PASSWORD|MONGO_INITDB_ROOT_PASSWORD|DSN)\b/i
const DOCKER_PLACEHOLDER_RE = /^(?:your[_-]|changeme|example|placeholder|dummy|test|xxx|\*{3,}|<.*>|\$\{[^}]+\}|\$[A-Z0-9_]+)$/i
const DB_PORTS_RE = /["']?(?:0\.0\.0\.0:|:::\s*)?(5432|27017|6379|3306|9200|11211):(?:5432|27017|6379|3306|9200|11211)["']?/

export function scanDockerfileContent(filePath: string, content: string, now = new Date().toISOString()): Finding[] {
  const file = toPosixPath(filePath).replace(/^\.\//, "")
  const lines = content.split(/\r?\n/)
  const findings: Finding[] = []
  const seen = new Set<string>()

  const push = (item: Omit<Finding, "id" | "status" | "source" | "createdAt" | "updatedAt">) => {
    const id = createFindingId(file, item.ruleId, item.snippet)
    if (seen.has(id)) return
    seen.add(id)
    findings.push({
      ...item,
      id,
      status: "OPEN",
      source: "docker",
      createdAt: now,
      updatedAt: now,
    })
  }

  let lastUser: string | undefined
  let lastUserLine = 1
  let hasFrom = false

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (/\bmitsu-ignore\b/i.test(raw)) continue

    if (/^FROM\s+/i.test(trimmed)) {
      hasFrom = true
      if (/^FROM\s+\S+:latest(?:\s|$)/i.test(trimmed)) {
        push({
          severity: "MEDIUM",
          category: "Container Security / Supply Chain",
          ruleId: "DOCKER_LATEST_TAG",
          title: "Mutable :latest base image tag in Dockerfile",
          file,
          lineStart: i + 1,
          lineEnd: i + 1,
          snippet: trimmed.slice(0, 180),
          description: "Using :latest makes builds non-reproducible and can pull breaking or compromised images.",
          recommendation: "Pin the base image to an explicit version tag or SHA-256 digest.",
        })
      }
      continue
    }

    const userMatch = /^USER\s+([^\s#]+)/i.exec(trimmed)
    if (userMatch) {
      lastUser = userMatch[1]!.toLowerCase()
      lastUserLine = i + 1
      continue
    }

    const envArgMatch = /^(?:ENV|ARG)\s+([A-Za-z0-9_]+)\s*(?:=|\s+)\s*(.+)$/i.exec(trimmed)
    if (envArgMatch) {
      const key = envArgMatch[1]!
      const val = envArgMatch[2]!.trim().replace(/^["']|["']$/g, "")
      if (DOCKER_SECRET_KEY_RE.test(key) && val && !DOCKER_PLACEHOLDER_RE.test(val)) {
        push({
          severity: "CRITICAL",
          category: "A02:2021 Cryptographic Failures / Container Secret",
          ruleId: "DOCKER_SECRET_IN_ENV_ARG",
          title: `Hardcoded secret in Dockerfile ${trimmed.split(/\s+/)[0]!.toUpperCase()} (${key})`,
          file,
          lineStart: i + 1,
          lineEnd: i + 1,
          snippet: maskSecret(`${trimmed.split(/\s+/)[0]} ${key}=***REDACTED***`),
          description: "Secrets embedded in ENV/ARG persist in image layers and are visible via `docker history`/`docker inspect`.",
          recommendation: "Remove hardcoded secrets from Dockerfile; inject at runtime via secrets or Docker BuildKit --mount=type=secret.",
        })
      }
    }
  }

  if (hasFrom && (!lastUser || lastUser === "root" || lastUser === "0" || lastUser.startsWith("0:"))) {
    push({
      severity: "HIGH",
      category: "Container Security / Least Privilege",
      ruleId: "DOCKER_ROOT_USER",
      title: "Container runs as root (missing non-root USER directive)",
      file,
      lineStart: lastUserLine,
      lineEnd: lastUserLine,
      snippet: lastUser ? `USER ${lastUser}` : "No USER directive in Dockerfile",
      description: "Running a container as root increases blast radius in the event of an application compromise or container escape.",
      recommendation: "Create and switch to a dedicated non-root user (e.g. `USER node` or `USER 10001:10001`).",
    })
  }

  return findings
}

export function scanDockerComposeContent(filePath: string, content: string, now = new Date().toISOString()): Finding[] {
  const file = toPosixPath(filePath).replace(/^\.\//, "")
  const lines = content.split(/\r?\n/)
  const findings: Finding[] = []
  const seen = new Set<string>()

  const push = (item: Omit<Finding, "id" | "status" | "source" | "createdAt" | "updatedAt">) => {
    const id = createFindingId(file, item.ruleId, item.snippet)
    if (seen.has(id)) return
    seen.add(id)
    findings.push({
      ...item,
      id,
      status: "OPEN",
      source: "docker",
      createdAt: now,
      updatedAt: now,
    })
  }

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    if (/\bmitsu-ignore\b/i.test(raw)) continue

    if (/^privileged\s*:\s*true\b/i.test(trimmed)) {
      push({
        severity: "CRITICAL",
        category: "Container Security / Privilege Escalation",
        ruleId: "DOCKER_PRIVILEGED",
        title: "Docker Compose service runs with privileged: true",
        file,
        lineStart: i + 1,
        lineEnd: i + 1,
        snippet: trimmed,
        description: "Privileged containers disable isolation and grant near-full host root capabilities.",
        recommendation: "Remove `privileged: true` and grant only the minimal Linux capabilities needed via `cap_add`.",
      })
    }

    if (/^network_mode\s*:\s*["']?host["']?\b/i.test(trimmed)) {
      push({
        severity: "HIGH",
        category: "Container Security / Network Isolation",
        ruleId: "DOCKER_HOST_NETWORK",
        title: "Docker Compose service uses network_mode: host",
        file,
        lineStart: i + 1,
        lineEnd: i + 1,
        snippet: trimmed,
        description: "Host networking shares the host's network namespace and exposes internal services on all interfaces.",
        recommendation: "Use a dedicated bridge network and publish only required ports bound to 127.0.0.1.",
      })
    }

    if (/^image\s*:\s*["']?[^\s"']+:latest["']?\s*$/i.test(trimmed)) {
      push({
        severity: "MEDIUM",
        category: "Container Security / Supply Chain",
        ruleId: "DOCKER_LATEST_TAG",
        title: "Mutable :latest container image tag in docker-compose",
        file,
        lineStart: i + 1,
        lineEnd: i + 1,
        snippet: trimmed,
        description: "Using `:latest` causes non-deterministic deployments and unexpected upstream changes.",
        recommendation: "Pin container images to explicit semantic versions or immutable digests.",
      })
    }

    // Exposed DB ports on 0.0.0.0 or unqualified host binding (exclude explicit 127.0.0.1 / localhost bindings)
    if (!/(?:127\.0\.0\.1|localhost|\[::1\]):/i.test(trimmed)) {
      const portMatch = DB_PORTS_RE.exec(trimmed)
      if (portMatch) {
        push({
          severity: "HIGH",
          category: "Container Security / Network Exposure",
          ruleId: "DOCKER_DB_PORT_PUBLIC",
          title: `Database port ${portMatch[1]} exposed on 0.0.0.0`,
          file,
          lineStart: i + 1,
          lineEnd: i + 1,
          snippet: trimmed.slice(0, 180),
          description: `Publishing database port ${portMatch[1]} without binding to 127.0.0.1 exposes it to all network interfaces.`,
          recommendation: `Bind the port explicitly to loopback (e.g. \`127.0.0.1:${portMatch[1]}:${portMatch[1]}\`) or keep it internal without \`ports:\`.`,
        })
      }
    }

    // Hardcoded secrets in compose environment
    const envItem = /^(?:-\s*)?([A-Za-z0-9_]+)\s*[:=]\s*(.+)$/.exec(trimmed)
    if (envItem) {
      const key = envItem[1]!
      const val = envItem[2]!.trim().replace(/^["']|["']$/g, "")
      if (DOCKER_SECRET_KEY_RE.test(key) && val && !DOCKER_PLACEHOLDER_RE.test(val)) {
        push({
          severity: "CRITICAL",
          category: "A02:2021 Cryptographic Failures / Container Secret",
          ruleId: "DOCKER_SECRET_IN_ENV_ARG",
          title: `Hardcoded secret in Docker Compose (${key})`,
          file,
          lineStart: i + 1,
          lineEnd: i + 1,
          snippet: `${key}=***REDACTED***`,
          description: "Hardcoding credentials in docker-compose files exposes secrets in git history and container configs.",
          recommendation: `Reference an environment variable (\`${key}=\${${key}}\`) or use Docker secrets.`,
        })
      }
    }
  }

  return findings
}

export function discoverDockerFiles(workspaceRoot: string, maxDepth = 4): string[] {
  const root = path.resolve(workspaceRoot)
  const gitignore = loadGitignoreMatcher(root)
  const files: string[] = []

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = toPosixPath(path.relative(root, full)).replace(/^\.\//, "")
      if (shouldIgnoreFile(rel)) continue
      const isDir = entry.isDirectory()
      if (gitignore.isIgnored(rel, isDir)) continue
      if (isDir) {
        walk(full, depth + 1)
      } else if (entry.isFile() && (DOCKERFILE_NAME_RE.test(entry.name) || COMPOSE_NAME_RE.test(entry.name))) {
        files.push(rel)
      }
    }
  }

  walk(root, 0)
  return files.sort((a, b) => a.localeCompare(b))
}

export function scanWorkspaceDockerFiles(workspaceRoot: string): {
  readonly files: string[]
  readonly findings: Finding[]
} {
  const root = path.resolve(workspaceRoot)
  const files = discoverDockerFiles(root)
  const findings: Finding[] = []
  for (const rel of files) {
    try {
      const content = fs.readFileSync(path.join(root, rel), "utf8")
      const base = path.posix.basename(rel)
      if (DOCKERFILE_NAME_RE.test(base)) {
        findings.push(...scanDockerfileContent(rel, content))
      } else {
        findings.push(...scanDockerComposeContent(rel, content))
      }
    } catch {
      // Skip unreadable file
    }
  }
  return { files, findings }
}

export async function runDepsAndDockerAudit(
  workspaceRoot: string,
  options?: {
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
    readonly now?: number
    readonly bypassCache?: boolean
  },
): Promise<DepsAuditReport> {
  const root = path.resolve(workspaceRoot)
  const { dependencies, manifests } = collectProjectDependencies(root)
  const osv = await queryOsvBatch(root, dependencies, options)
  const docker = scanWorkspaceDockerFiles(root)

  if (manifests.length > 0) {
    mergeScanResults(root, manifests, osv.findings, "deps")
  }
  if (docker.files.length > 0) {
    mergeScanResults(root, docker.files, docker.findings, "docker")
  }

  const combined = [...osv.findings, ...docker.findings]
  const summary = getOpenSummary(combined)
  const statusNote = osv.offline
    ? " (OSV.dev offline fallback)"
    : osv.cached
      ? " (OSV cache hit)"
      : ""
  const message =
    combined.length === 0
      ? `[DEPS+DOCKER] Clean — 0 issues across ${dependencies.length} package(s) & ${docker.files.length} Docker file(s)${statusNote} [0 tokens].`
      : `[DEPS+DOCKER] Found ${osv.findings.length} [DEPS] + ${docker.findings.length} [DOCKER] issue(s) across ${dependencies.length} package(s) & ${docker.files.length} Docker file(s)${statusNote} [0 tokens] — press ctrl+f.`

  return {
    dependencies,
    depFindings: osv.findings,
    dockerFindings: docker.findings,
    dockerFiles: docker.files,
    osvOffline: osv.offline,
    osvCached: osv.cached,
    summary,
    message,
  }
}
