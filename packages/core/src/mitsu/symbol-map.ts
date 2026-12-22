import fs from "fs"
import path from "path"
import { execFileSync } from "child_process"
import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"
import { loadPinnedFiles } from "./context-pins.js"
import { shouldIgnoreFile, toPosixPath } from "./scanner.js"

export const MAX_SYMBOL_MAP_TOKENS = 1_800
export const MAX_SYMBOL_MAP_CHARS = MAX_SYMBOL_MAP_TOKENS * 4 // ~7200 chars

export type SymbolKind = "fn" | "class" | "interface" | "type" | "route" | "entry" | "const" | "trait" | "enum"

export interface IndexedSymbol {
  readonly name: string
  readonly kind: SymbolKind
  readonly line: number
}

export interface IndexedFile {
  readonly path: string
  readonly language: "ts" | "js" | "py" | "go" | "rs"
  readonly mtimeMs: number
  readonly symbols: readonly IndexedSymbol[]
  readonly isEntrypoint: boolean
  readonly hasRoutes: boolean
}

export interface SymbolMapStats {
  readonly workspaceRoot: string
  readonly filesScanned: number
  readonly filesWithSymbols: number
  readonly totalSymbols: number
  readonly cacheHits: number
  readonly cacheMisses: number
  readonly estimatedTokens: number
  readonly budgetTokens: number
  readonly durationMs: number
}

export interface SymbolMapSnapshot {
  readonly workspaceRoot: string
  readonly files: readonly IndexedFile[]
  readonly stats: SymbolMapStats
}

interface WorkspaceCache {
  readonly files: Map<string, IndexedFile>
  lastBuiltAt: number
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".mitsucode",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
])

const LOCKFILES = new Set([
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
  "Pipfile.lock",
])

const EXT_TO_LANG: Record<string, IndexedFile["language"]> = {
  ".ts": "ts",
  ".tsx": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".js": "js",
  ".jsx": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".py": "py",
  ".go": "go",
  ".rs": "rs",
}

const MAX_FILE_BYTES = 256 * 1024
const MAX_FILES_PER_WORKSPACE = 2_000
const MAX_SYMBOLS_PER_FILE = 18

const workspaceCaches = new Map<string, WorkspaceCache>()

export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

export function clearSymbolMapCache(workspaceRoot?: string): void {
  if (workspaceRoot) {
    workspaceCaches.delete(path.resolve(workspaceRoot))
  } else {
    workspaceCaches.clear()
  }
}

function loadGitignorePatterns(workspaceRoot: string): string[] {
  const ignoreFile = path.join(workspaceRoot, ".gitignore")
  try {
    if (!fs.existsSync(ignoreFile)) return []
    return fs
      .readFileSync(ignoreFile, "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && !line.startsWith("!"))
  } catch {
    return []
  }
}

function matchesGitignore(relPosix: string, patterns: readonly string[]): boolean {
  if (patterns.length === 0) return false
  const base = path.posix.basename(relPosix)
  for (const raw of patterns) {
    const clean = raw.replace(/^\//, "").replace(/\/$/, "")
    if (!clean) continue
    if (clean.includes("*")) {
      const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
      try {
        const re = new RegExp(`(^|/)${escaped}(/|$)`)
        if (re.test(relPosix)) return true
      } catch {
        // ignore malformed pattern
      }
    } else if (relPosix === clean || relPosix.startsWith(`${clean}/`) || base === clean || relPosix.includes(`/${clean}/`)) {
      return true
    }
  }
  return false
}

function isBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 512)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function isEntrypointPath(relPosix: string): boolean {
  const base = path.posix.basename(relPosix).toLowerCase()
  return (
    base === "index.ts" ||
    base === "index.tsx" ||
    base === "index.js" ||
    base === "main.ts" ||
    base === "main.js" ||
    base === "main.py" ||
    base === "main.go" ||
    base === "main.rs" ||
    base === "lib.rs" ||
    base === "app.ts" ||
    base === "app.tsx" ||
    base === "app.py" ||
    base === "server.ts" ||
    base === "server.js"
  )
}

export function extractSymbols(content: string, lang: IndexedFile["language"]): IndexedSymbol[] {
  const lines = content.split(/\r?\n/)
  const out: IndexedSymbol[] = []
  const seen = new Set<string>()

  const push = (name: string, kind: SymbolKind, line: number) => {
    const clean = name.trim()
    if (!clean) return
    const key = `${kind}:${clean}`
    if (seen.has(key)) return
    seen.add(key)
    if (out.length < MAX_SYMBOLS_PER_FILE) {
      out.push({ name: clean, kind, line })
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const lineNo = i + 1

    if (lang === "ts" || lang === "js") {
      let m = line.match(/^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/)
      if (m?.[1]) {
        push(m[1], "fn", lineNo)
        continue
      }
      m = line.match(/^\s*export\s+(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/)
      if (m?.[1]) {
        push(m[1], "class", lineNo)
        continue
      }
      m = line.match(/^\s*export\s+interface\s+([A-Za-z_$][\w$]*)/)
      if (m?.[1]) {
        push(m[1], "interface", lineNo)
        continue
      }
      m = line.match(/^\s*export\s+type\s+([A-Za-z_$][\w$]*)/)
      if (m?.[1]) {
        push(m[1], "type", lineNo)
        continue
      }
      m = line.match(/^\s*export\s+enum\s+([A-Za-z_$][\w$]*)/)
      if (m?.[1]) {
        push(m[1], "enum", lineNo)
        continue
      }
      m = line.match(/^\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|[A-Za-z_$][\w$]*\s*=>|function)/)
      if (m?.[1]) {
        push(m[1], "fn", lineNo)
        continue
      }
      m = line.match(/\b(?:app|router|server|hono|fastify)\.(get|post|put|delete|patch|all|use)\s*\(\s*["'`]([^"'`]+)["'`]/)
      if (m?.[1] && m?.[2]) {
        push(`${m[1].toUpperCase()} ${m[2]}`, "route", lineNo)
        continue
      }
    } else if (lang === "py") {
      let m = line.match(/^class\s+([A-Za-z_]\w*)/)
      if (m?.[1]) {
        push(m[1], "class", lineNo)
        continue
      }
      m = line.match(/^(?:async\s+)?def\s+([A-Za-z]\w*)\s*\(/)
      if (m?.[1]) {
        push(m[1], "fn", lineNo)
        continue
      }
      m = line.match(/^@(?:app|router|bp)\.(get|post|put|delete|patch|route)\s*\(\s*["']([^"']+)["']/)
      if (m?.[1] && m?.[2]) {
        push(`${m[1].toUpperCase()} ${m[2]}`, "route", lineNo)
        continue
      }
      if (/^if\s+__name__\s*==\s*["']__main__["']/.test(line)) {
        push("__main__", "entry", lineNo)
      }
    } else if (lang === "go") {
      let m = line.match(/^func\s+(?:\([^)]+\)\s*)?([A-Z]\w*)\s*\(/)
      if (m?.[1]) {
        push(m[1], "fn", lineNo)
        continue
      }
      if (/^func\s+main\s*\(/.test(line)) {
        push("main", "entry", lineNo)
        continue
      }
      m = line.match(/^type\s+([A-Z]\w*)\s+struct\b/)
      if (m?.[1]) {
        push(m[1], "class", lineNo)
        continue
      }
      m = line.match(/^type\s+([A-Z]\w*)\s+interface\b/)
      if (m?.[1]) {
        push(m[1], "interface", lineNo)
        continue
      }
      m = line.match(/\b(?:HandleFunc|Handle|GET|POST|PUT|DELETE|PATCH)\s*\(\s*"([^"]+)"/)
      if (m?.[1]) {
        push(m[1], "route", lineNo)
        continue
      }
    } else if (lang === "rs") {
      let m = line.match(/^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_]\w*)/)
      if (m?.[1]) {
        push(m[1], "fn", lineNo)
        continue
      }
      if (/^\s*(?:async\s+)?fn\s+main\s*\(/.test(line)) {
        push("main", "entry", lineNo)
        continue
      }
      m = line.match(/^\s*pub(?:\([^)]*\))?\s+struct\s+([A-Za-z_]\w*)/)
      if (m?.[1]) {
        push(m[1], "class", lineNo)
        continue
      }
      m = line.match(/^\s*pub(?:\([^)]*\))?\s+enum\s+([A-Za-z_]\w*)/)
      if (m?.[1]) {
        push(m[1], "enum", lineNo)
        continue
      }
      m = line.match(/^\s*pub(?:\([^)]*\))?\s+trait\s+([A-Za-z_]\w*)/)
      if (m?.[1]) {
        push(m[1], "trait", lineNo)
        continue
      }
      m = line.match(/#\[(get|post|put|delete|patch)\s*\(\s*"([^"]+)"/)
      if (m?.[1] && m?.[2]) {
        push(`${m[1].toUpperCase()} ${m[2]}`, "route", lineNo)
        continue
      }
    }
  }

  return out
}

function collectSourceFiles(workspaceRoot: string, gitignore: readonly string[]): string[] {
  const results: string[] = []
  const stack: string[] = [workspaceRoot]

  while (stack.length > 0 && results.length < MAX_FILES_PER_WORKSPACE) {
    const dir = stack.pop()!
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      const rel = toPosixPath(path.relative(workspaceRoot, full))
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        if (matchesGitignore(rel, gitignore)) continue
        stack.push(full)
      } else if (entry.isFile()) {
        if (LOCKFILES.has(entry.name)) continue
        const ext = path.extname(entry.name).toLowerCase()
        if (!EXT_TO_LANG[ext]) continue
        if (shouldIgnoreFile(rel)) continue
        if (matchesGitignore(rel, gitignore)) continue
        results.push(full)
        if (results.length >= MAX_FILES_PER_WORKSPACE) break
      }
    }
  }
  return results
}

function getRecentlyModifiedGitFiles(workspaceRoot: string): Set<string> {
  const hot = new Set<string>()
  try {
    const status = execFileSync("git", ["status", "--porcelain"], {
      cwd: workspaceRoot,
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    })
    for (const line of status.split(/\r?\n/)) {
      const file = line.slice(3).trim()
      if (file) hot.add(toPosixPath(file))
    }
  } catch {
    // Non-git workspace or git unavailable.
  }
  return hot
}

export function buildSymbolMap(
  workspaceRoot: string,
  options: { readonly forceRefresh?: boolean; readonly budgetTokens?: number } = {},
): SymbolMapSnapshot {
  const started = Date.now()
  const root = path.resolve(workspaceRoot)
  const budgetTokens = options.budgetTokens ?? MAX_SYMBOL_MAP_TOKENS

  let cache = workspaceCaches.get(root)
  if (!cache || options.forceRefresh) {
    cache = { files: new Map(), lastBuiltAt: 0 }
    workspaceCaches.set(root, cache)
  }

  const gitignore = loadGitignorePatterns(root)
  const absFiles = collectSourceFiles(root, gitignore)
  const currentRelSet = new Set<string>()
  let cacheHits = 0
  let cacheMisses = 0

  for (const absPath of absFiles) {
    const rel = toPosixPath(path.relative(root, absPath))
    currentRelSet.add(rel)

    let stat: fs.Stats
    try {
      stat = fs.statSync(absPath)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue

    const cached = cache.files.get(rel)
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      cacheHits++
      continue
    }

    let buf: Buffer
    try {
      buf = fs.readFileSync(absPath)
    } catch {
      continue
    }
    if (isBinaryBuffer(buf)) continue

    cacheMisses++

    const ext = path.extname(absPath).toLowerCase()
    const lang = EXT_TO_LANG[ext]
    if (!lang) continue

    const symbols = extractSymbols(buf.toString("utf8"), lang)
    const entry: IndexedFile = {
      path: rel,
      language: lang,
      mtimeMs: stat.mtimeMs,
      symbols,
      isEntrypoint: isEntrypointPath(rel) || symbols.some((s) => s.kind === "entry"),
      hasRoutes: symbols.some((s) => s.kind === "route"),
    }
    cache.files.set(rel, entry)
  }

  // Prune deleted files from cache.
  for (const cachedRel of Array.from(cache.files.keys())) {
    if (!currentRelSet.has(cachedRel)) {
      cache.files.delete(cachedRel)
    }
  }
  cache.lastBuiltAt = Date.now()

  const pinned = new Set(loadPinnedFiles(root))
  const gitHot = getRecentlyModifiedGitFiles(root)

  const ranked = Array.from(cache.files.values()).sort((a, b) => {
    const score = (f: IndexedFile) =>
      (pinned.has(f.path) ? 1000 : 0) +
      (gitHot.has(f.path) ? 500 : 0) +
      (f.isEntrypoint ? 200 : 0) +
      (f.hasRoutes ? 150 : 0) +
      Math.min(f.symbols.length, 20)
    const diff = score(b) - score(a)
    if (diff !== 0) return diff
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs
    return a.path.localeCompare(b.path)
  })

  const totalSymbols = ranked.reduce((sum, f) => sum + f.symbols.length, 0)
  const filesWithSymbols = ranked.filter((f) => f.symbols.length > 0).length
  const rendered = renderSymbolMapSlice(ranked, budgetTokens)

  return {
    workspaceRoot: root,
    files: ranked,
    stats: {
      workspaceRoot: root,
      filesScanned: absFiles.length,
      filesWithSymbols,
      totalSymbols,
      cacheHits,
      cacheMisses,
      estimatedTokens: estimateTokens(rendered),
      budgetTokens,
      durationMs: Math.max(1, Date.now() - started),
    },
  }
}

export function renderSymbolMapSlice(
  files: readonly IndexedFile[],
  budgetTokens: number = MAX_SYMBOL_MAP_TOKENS,
): string {
  const maxChars = Math.max(200, budgetTokens * 4)
  const header = "# Workspace Symbol Map (/map — local zero-token index)\n"
  const lines: string[] = [header]
  let currentChars = header.length

  for (const file of files) {
    if (file.symbols.length === 0 && !file.isEntrypoint) continue
    const syms = file.symbols
      .map((s) => `${s.kind}:${s.name}@${s.line}`)
      .join(", ")
    const entryTag = file.isEntrypoint ? " [entry]" : ""
    const row = `${file.path}${entryTag}: ${syms || "(entrypoint)"}\n`
    if (currentChars + row.length > maxChars) {
      const remaining = files.length - lines.length + 1
      const footer = `... (+${Math.max(1, remaining)} more files omitted to stay within <=${budgetTokens} token budget)\n`
      if (currentChars + footer.length <= maxChars) {
        lines.push(footer)
      }
      break
    }
    lines.push(row)
    currentChars += row.length
  }

  return lines.join("").trimEnd()
}

const MITSU_SYMBOL_MAP_KEY = Instructions.Key.make("mitsu/symbol-map")

const SymbolMapInstructionSchema = Schema.Struct({
  text: Schema.String,
})

export function buildSymbolMapInstructions(
  workspaceRoot: string,
  budgetTokens: number = MAX_SYMBOL_MAP_TOKENS,
): Instructions.List {
  try {
    const snap = buildSymbolMap(workspaceRoot, { budgetTokens })
    if (snap.files.length === 0) return Instructions.empty
    const text = renderSymbolMapSlice(snap.files, budgetTokens)
    if (!text) return Instructions.empty
    return Instructions.make({
      key: MITSU_SYMBOL_MAP_KEY,
      codec: Schema.toCodecJson(SymbolMapInstructionSchema),
      read: Effect.succeed({ text }),
      render: {
        initial: (v) => v.text,
        changed: (_prev, current) => current.text,
      },
    })
  } catch {
    return Instructions.empty
  }
}

export interface MapCommandResult {
  readonly ok: boolean
  readonly title: string
  readonly message: string
  readonly snapshot: SymbolMapSnapshot
  readonly preview: string
}

export function runMapCommand(workspaceRoot: string, arg?: string): MapCommandResult {
  const sub = (arg ?? "").trim().toLowerCase()
  const forceRefresh = sub === "refresh" || sub === "rebuild" || sub === "--refresh"
  const snapshot = buildSymbolMap(workspaceRoot, { forceRefresh })
  const preview = renderSymbolMapSlice(snapshot.files, MAX_SYMBOL_MAP_TOKENS)
  const s = snapshot.stats

  if (sub === "stats") {
    return {
      ok: true,
      title: "Symbol Map Stats [0 tokens]",
      message: [
        `Files indexed: ${s.filesScanned} (${s.filesWithSymbols} with symbols)`,
        `Total symbols: ${s.totalSymbols}`,
        `Cache: ${s.cacheHits} hits / ${s.cacheMisses} misses`,
        `Context slice: ~${s.estimatedTokens}/${s.budgetTokens} tokens (${s.durationMs}ms)`,
      ].join(" · "),
      snapshot,
      preview,
    }
  }

  const topPreview = preview
    .split("\n")
    .slice(1, 7)
    .join("\n")

  return {
    ok: true,
    title: forceRefresh ? "Symbol Map Refreshed [0 tokens]" : "Symbol Map (/map) [0 tokens]",
    message: `${s.filesScanned} files, ${s.totalSymbols} symbols (~${s.estimatedTokens}/${s.budgetTokens} tok, ${s.cacheHits} cached, ${s.durationMs}ms)\n${topPreview}`,
    snapshot,
    preview,
  }
}
