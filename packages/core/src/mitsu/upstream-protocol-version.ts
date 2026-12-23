import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const DEFAULT_UPSTREAM_OPENCODE_VERSION = "2.6.7"
export const UPSTREAM_VERSION_TTL_MS = 6 * 60 * 60 * 1000
export const UPSTREAM_VERSION_TIMEOUT_MS = 3_000

export const UPSTREAM_REGISTRY_SOURCES = [
  { kind: "npm" as const, url: "https://registry.npmjs.org/@opencode/cli/latest" },
  { kind: "github" as const, url: "https://api.github.com/repos/anomalyco/opencode/releases/latest" },
  { kind: "npm" as const, url: "https://registry.npmjs.org/opencode-ai/latest" },
] as const

export type UpstreamVersionSource = "live" | "cached" | "fallback"

export interface UpstreamVersionCacheEntry {
  readonly version: string
  readonly checkedAt: number
}

export interface UpstreamProtocolVersionInfo {
  readonly version: string
  readonly source: UpstreamVersionSource
  readonly checkedAt?: number
}

export interface UpstreamVersionSyncOptions {
  readonly force?: boolean
  readonly cachePath?: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly ttlMs?: number
  readonly now?: () => number
  readonly sources?: ReadonlyArray<{ readonly kind: "npm" | "github"; readonly url: string }>
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function normalizeSemver(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return undefined
  const [, major, minor, patch, pre] = match
  return pre ? `${Number(major)}.${Number(minor)}.${Number(patch)}-${pre}` : `${Number(major)}.${Number(minor)}.${Number(patch)}`
}

export function compareSemver(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a.trim())
  const mb = SEMVER_RE.exec(b.trim())
  if (!ma || !mb) return 0
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  const preA = ma[4]
  const preB = mb[4]
  if (!preA && !preB) return 0
  if (!preA) return 1
  if (!preB) return -1
  return preA === preB ? 0 : preA > preB ? 1 : -1
}

export function resolveUpstreamVersionCachePath(): string {
  const cacheHome = process.env.XDG_CACHE_HOME?.trim()
  const base = cacheHome ? path.resolve(cacheHome) : path.join(os.homedir(), ".cache")
  return path.join(base, "mitsucode", "upstream-version.json")
}

export function readUpstreamVersionCache(cachePath = resolveUpstreamVersionCachePath()): UpstreamVersionCacheEntry | undefined {
  try {
    if (!fs.existsSync(cachePath)) return undefined
    const raw = fs.readFileSync(cachePath, "utf8")
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const version = normalizeSemver(parsed?.version)
    const checkedAt = typeof parsed?.checkedAt === "number" && Number.isFinite(parsed.checkedAt) ? parsed.checkedAt : undefined
    if (!version || checkedAt === undefined) return undefined
    return { version, checkedAt }
  } catch {
    return undefined
  }
}

export function writeUpstreamVersionCache(
  entry: UpstreamVersionCacheEntry,
  cachePath = resolveUpstreamVersionCachePath(),
): void {
  const normalized = normalizeSemver(entry.version)
  if (!normalized) return
  try {
    const dir = path.dirname(cachePath)
    fs.mkdirSync(dir, { recursive: true })
    const payload = JSON.stringify({ version: normalized, checkedAt: entry.checkedAt }, null, 2) + "\n"
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, payload, "utf8")
    try {
      fs.renameSync(tmp, cachePath)
    } catch {
      fs.writeFileSync(cachePath, payload, "utf8")
      try {
        fs.unlinkSync(tmp)
      } catch {
        // ignore cleanup errors
      }
    }
  } catch {
    // non-fatal: cache write failures must never break requests
  }
}

interface RuntimeState {
  initialized: boolean
  version: string
  source: UpstreamVersionSource
  checkedAt?: number
  inflight?: Promise<UpstreamProtocolVersionInfo>
}

const state: RuntimeState = {
  initialized: false,
  version: DEFAULT_UPSTREAM_OPENCODE_VERSION,
  source: "fallback",
}

function ensureLoaded(cachePath?: string): void {
  if (state.initialized && cachePath === undefined) return
  const cached = readUpstreamVersionCache(cachePath)
  state.initialized = true
  if (cached && compareSemver(cached.version, state.version) >= 0) {
    state.version = cached.version
    state.source = "cached"
    state.checkedAt = cached.checkedAt
  }
}

/** Reset in-memory state (primarily for deterministic unit tests). */
export function resetUpstreamProtocolVersionState(options?: {
  readonly version?: string
  readonly source?: UpstreamVersionSource
  readonly checkedAt?: number
  readonly initialized?: boolean
}): void {
  state.initialized = options?.initialized ?? false
  state.version = options?.version ?? DEFAULT_UPSTREAM_OPENCODE_VERSION
  state.source = options?.source ?? "fallback"
  state.checkedAt = options?.checkedAt
  state.inflight = undefined
}

export function getUpstreamProtocolVersion(cachePath?: string): string {
  ensureLoaded(cachePath)
  return state.version
}

export function getUpstreamProtocolVersionInfo(cachePath?: string): UpstreamProtocolVersionInfo {
  ensureLoaded(cachePath)
  return {
    version: state.version,
    source: state.source,
    checkedAt: state.checkedAt,
  }
}

async function fetchVersionFromSource(
  source: { readonly kind: "npm" | "github"; readonly url: string },
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<string | undefined> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { Accept: "application/json" }
    if (source.kind === "github") {
      headers["User-Agent"] = "mitsucode-protocol-sync/1.0"
    }
    const res = await fetchImpl(source.url, { method: "GET", headers, signal: controller.signal })
    if (!res.ok) return undefined
    const json = (await res.json()) as Record<string, unknown>
    const raw = source.kind === "github" ? json?.tag_name : json?.version
    return normalizeSemver(raw)
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export async function refreshUpstreamProtocolVersion(
  options?: UpstreamVersionSyncOptions,
): Promise<UpstreamProtocolVersionInfo> {
  const cachePath = options?.cachePath ?? resolveUpstreamVersionCachePath()
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  const timeoutMs = options?.timeoutMs ?? UPSTREAM_VERSION_TIMEOUT_MS
  const ttlMs = options?.ttlMs ?? UPSTREAM_VERSION_TTL_MS
  const now = options?.now ?? Date.now
  const sources = options?.sources ?? UPSTREAM_REGISTRY_SOURCES
  const force = options?.force ?? false

  ensureLoaded(options?.cachePath)

  const cached = readUpstreamVersionCache(cachePath)
  if (cached && compareSemver(cached.version, state.version) > 0) {
    state.version = cached.version
    state.source = "cached"
    state.checkedAt = cached.checkedAt
  }

  const timestamp = now()
  const lastChecked = state.checkedAt ?? cached?.checkedAt
  if (!force && lastChecked !== undefined && timestamp - lastChecked < ttlMs) {
    return getUpstreamProtocolVersionInfo(options?.cachePath)
  }

  if (state.inflight && !force) {
    return state.inflight
  }

  const run = (async (): Promise<UpstreamProtocolVersionInfo> => {
    let best: string | undefined
    for (const src of sources) {
      const candidate = await fetchVersionFromSource(src, fetchImpl, timeoutMs)
      if (!candidate) continue
      if (!best || compareSemver(candidate, best) > 0) {
        best = candidate
      }
      // If the primary npm source succeeded with a version >= current, avoid extra requests.
      if (src.kind === "npm" && compareSemver(candidate, state.version) >= 0) {
        break
      }
    }

    if (best) {
      const nextVersion = compareSemver(best, state.version) > 0 ? best : state.version
      state.version = nextVersion
      state.source = "live"
      state.checkedAt = now()
      writeUpstreamVersionCache({ version: nextVersion, checkedAt: state.checkedAt }, cachePath)
    }

    return {
      version: state.version,
      source: state.source,
      checkedAt: state.checkedAt,
    }
  })()

  state.inflight = run
  try {
    return await run
  } finally {
    if (state.inflight === run) {
      state.inflight = undefined
    }
  }
}

/** Non-blocking background sync invoked on CLI/server startup. Never throws or blocks startup. */
export function startUpstreamProtocolVersionSync(options?: UpstreamVersionSyncOptions): void {
  void refreshUpstreamProtocolVersion(options).catch(() => {})
}

const OUTDATED_VERSION_PATTERNS = [
  /update\s+opencode\s+to\s+the\s+latest\s+version/i,
  /opencode\s+version\s+is\s+(?:outdated|unsupported|too\s+old)/i,
  /client\s+version\s+(?:is\s+)?(?:outdated|unsupported|too\s+old)/i,
]

export function isOutdatedOpenCodeVersionError(body: string | undefined | null): boolean {
  if (!body) return false
  return OUTDATED_VERSION_PATTERNS.some((pattern) => pattern.test(body))
}

export function isOpencodeGatewayUrl(url: string | undefined | null): boolean {
  if (!url) return false
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    return host === "opencode.ai" || host.endsWith(".opencode.ai")
  } catch {
    return false
  }
}

/**
 * Wraps a `fetch`-compatible call to OpenCode gateway endpoints with a single reactive retry
 * when the gateway responds with an outdated-client-version error.
 */
export async function fetchWithOutdatedVersionRetry(
  url: string,
  buildInit: (protocolVersion: string) => RequestInit,
  options?: {
    readonly fetchImpl?: typeof fetch
    readonly syncOptions?: UpstreamVersionSyncOptions
  },
): Promise<Response> {
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch
  const firstVersion = getUpstreamProtocolVersion(options?.syncOptions?.cachePath)
  const firstResponse = await fetchImpl(url, buildInit(firstVersion))
  if (firstResponse.ok || firstResponse.status < 400) return firstResponse

  let body = ""
  try {
    body = await firstResponse.clone().text()
  } catch {
    return firstResponse
  }
  if (!isOutdatedOpenCodeVersionError(body)) return firstResponse

  const refreshed = await refreshUpstreamProtocolVersion({
    ...options?.syncOptions,
    force: true,
    fetchImpl: options?.syncOptions?.fetchImpl ?? fetchImpl,
  })
  // Exactly 1 retry — never loop even if the second attempt still fails.
  return fetchImpl(url, buildInit(refreshed.version))
}
