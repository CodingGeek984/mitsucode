import { Database as BunSqliteDatabase } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { resolveBinaryPath } from "./platform.js"

export const DB_QUERY_TIMEOUT_MS = 10_000
export const DB_MAX_QUERY_ROWS = 100
export const DB_MAX_SAMPLE_ROWS = 50
export const DB_MAX_CELL_CHARS = 80
export const DB_MAX_SCHEMA_TOKENS = 800

export type DbDialect = "sqlite" | "postgres" | "mysql" | "redis"

export interface DbConnectionInfo {
  readonly dialect: DbDialect
  readonly target: string // raw URL or file path (never printed raw)
  readonly maskedTarget: string
  readonly source: string
}

export interface DbGuardDecision {
  readonly allowed: boolean
  readonly requiresConfirmation?: boolean
  readonly reason: string
}

export interface DbQueryResult {
  readonly ok: boolean
  readonly blockedByGuard?: boolean
  readonly columns: readonly string[]
  readonly rows: readonly Record<string, unknown>[]
  readonly rowCount: number
  readonly truncated: boolean
  readonly formatted: string
  readonly message: string
}

const SENSITIVE_COL_RE = /(password|passwd|pwd|secret|token|api_?key|hash|salt|private_?key|credit_?card|ssn)/i
const SQL_WRITE_KEYWORDS =
  /\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|REPLACE|MERGE|GRANT|REVOKE|ATTACH|DETACH|VACUUM|REINDEX|COPY)\b/i

function isDestructiveSql(stmt: string): boolean {
  if (/\b(DROP|TRUNCATE)\b/i.test(stmt)) return true
  if (/\bDELETE\s+FROM\b/i.test(stmt) && !/\bWHERE\b/i.test(stmt)) return true
  return false
}
const REDIS_READONLY_CMDS = new Set([
  "GET", "MGET", "HGET", "HGETALL", "LRANGE", "LLEN", "SMEMBERS", "SCARD", "ZRANGE", "ZCARD",
  "KEYS", "SCAN", "TTL", "PTTL", "TYPE", "EXISTS", "DBSIZE", "INFO", "PING", "ECHO",
])
const REDIS_DANGEROUS_CMDS = new Set(["FLUSHDB", "FLUSHALL", "DEL", "UNLINK", "SET", "HSET", "RPUSH", "LPUSH", "CONFIG", "SHUTDOWN"])

export function maskDbUrl(raw: string): string {
  const trimmed = raw.trim()
  try {
    if (/^(postgres(?:ql)?|mysql|redis(?:s)?):\/\//i.test(trimmed)) {
      const u = new URL(trimmed)
      if (u.password) u.password = "***"
      return u.toString()
    }
  } catch {
    // fallback regex mask
  }
  return trimmed.replace(/(:\/\/[^:@/\s]+:)([^@/\s]+)(@)/g, "$1***$3")
}

function parseDotEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {}
  try {
    if (!fs.existsSync(filePath)) return out
    for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/.exec(line)
      if (!m) continue
      out[m[1]!] = m[2]!.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "")
    }
  } catch {
    // ignore
  }
  return out
}

export function detectDbDialect(target: string): DbDialect {
  const lower = target.trim().toLowerCase()
  if (lower.startsWith("postgres://") || lower.startsWith("postgresql://")) return "postgres"
  if (lower.startsWith("mysql://") || lower.startsWith("mariadb://")) return "mysql"
  if (lower.startsWith("redis://") || lower.startsWith("rediss://")) return "redis"
  return "sqlite"
}

export function discoverDbConnections(workspaceRoot = process.cwd()): DbConnectionInfo[] {
  const root = path.resolve(workspaceRoot)
  const envMerged: Record<string, string | undefined> = {
    ...parseDotEnvFile(path.join(root, ".env")),
    ...parseDotEnvFile(path.join(root, ".env.local")),
    ...process.env,
  }
  const keys = ["DATABASE_URL", "POSTGRES_URL", "MYSQL_URL", "SQLITE_PATH", "REDIS_URL"] as const
  const found: DbConnectionInfo[] = []
  const seen = new Set<string>()
  for (const key of keys) {
    const val = envMerged[key]?.trim()
    if (!val || seen.has(val)) continue
    seen.add(val)
    found.push({
      dialect: detectDbDialect(val),
      target: val,
      maskedTarget: maskDbUrl(val),
      source: key,
    })
  }
  return found
}

/**
 * Strict GUARD validator for SQL & Redis commands.
 * Read-only by default; blocks all mutating/stacked write statements unless `allowWrite: true`.
 */
export function validateDbStatement(
  statement: string,
  dialect: DbDialect,
  options?: { readonly allowWrite?: boolean; readonly confirmDestructive?: boolean },
): DbGuardDecision {
  const trimmed = statement.trim()
  if (!trimmed) return { allowed: false, reason: "Empty statement." }

  if (dialect === "redis") {
    const cmd = trimmed.split(/\s+/)[0]!.toUpperCase()
    if (REDIS_READONLY_CMDS.has(cmd)) return { allowed: true, reason: "Read-only Redis command." }
    if (!options?.allowWrite) {
      return {
        allowed: false,
        reason: `GUARD blocked mutating Redis command '${cmd}' in Read-Only mode. Pass --allow-write to permit writes.`,
      }
    }
    if (REDIS_DANGEROUS_CMDS.has(cmd) && (cmd === "FLUSHDB" || cmd === "FLUSHALL") && !options.confirmDestructive) {
      return {
        allowed: false,
        requiresConfirmation: true,
        reason: `GUARD requires explicit confirmation for destructive Redis command '${cmd}'.`,
      }
    }
    return { allowed: true, reason: "Write explicitly allowed." }
  }

  // Strip SQL comments and single-quoted string literals (preserving '' escapes)
  // so legitimate read-only queries like `SELECT * FROM logs WHERE action = 'DELETE'` or `WHERE s = ';'` are not falsely blocked.
  const stripped = trimmed
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/'(?:''|[^'])*'/g, "''")
    .trim()

  // Split stacked statements on ';' (ignoring trailing semicolon)
  const statements = stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)

  for (const stmt of statements) {
    const upper = stmt.toUpperCase()
    const isReadOnlyStart =
      upper.startsWith("SELECT ") ||
      upper.startsWith("WITH ") ||
      upper.startsWith("EXPLAIN ") ||
      upper.startsWith("SHOW ") ||
      upper.startsWith("DESCRIBE ") ||
      upper.startsWith("DESC ") ||
      /^PRAGMA\s+(TABLE_INFO|INDEX_LIST|FOREIGN_KEY_LIST|DATABASE_LIST)\b/i.test(stmt)

    const hasWriteKeyword = SQL_WRITE_KEYWORDS.test(stmt)
    if (!isReadOnlyStart || hasWriteKeyword) {
      if (!options?.allowWrite) {
        return {
          allowed: false,
          reason: `GUARD blocked mutating/unsafe SQL statement in Read-Only mode ("${stmt.slice(0, 60)}"). Pass --allow-write to permit writes.`,
        }
      }
      if (isDestructiveSql(stmt) && !options.confirmDestructive) {
        return {
          allowed: false,
          requiresConfirmation: true,
          reason: `GUARD requires explicit confirmation for destructive SQL (DROP/TRUNCATE/DELETE without WHERE).`,
        }
      }
    }
  }

  return { allowed: true, reason: "Read-only SQL validated." }
}

function formatCell(col: string, val: unknown, raw: boolean): string {
  if (!raw && SENSITIVE_COL_RE.test(col) && val !== null && val !== undefined) {
    return "[REDACTED]"
  }
  const str = val === null || val === undefined ? "NULL" : typeof val === "object" ? JSON.stringify(val) : String(val)
  const clean = str.replace(/\s+/g, " ").trim()
  return clean.length > DB_MAX_CELL_CHARS ? `${clean.slice(0, DB_MAX_CELL_CHARS - 3)}...` : clean
}

export function formatRowsTable(columns: readonly string[], rows: readonly Record<string, unknown>[], raw = false): string {
  if (columns.length === 0) return "(no columns)"
  const header = `| ${columns.join(" | ")} |`
  const sep = `| ${columns.map(() => "---").join(" | ")} |`
  const body = rows.map((r) => `| ${columns.map((c) => formatCell(c, r[c], raw)).join(" | ")} |`)
  return [header, sep, ...body].join("\n")
}

export class DbInspectorManager {
  private connection: DbConnectionInfo | null = null
  private sqlite: BunSqliteDatabase | null = null

  getStatus(): { readonly connected: boolean; readonly connection: DbConnectionInfo | null } {
    return { connected: this.connection !== null, connection: this.connection }
  }

  connect(targetOrName?: string, workspaceRoot = process.cwd()): { readonly ok: boolean; readonly message: string } {
    this.disconnect()
    let info: DbConnectionInfo | undefined
    if (targetOrName?.trim()) {
      const t = targetOrName.trim()
      const discovered = discoverDbConnections(workspaceRoot)
      const byName = discovered.find((d) => d.source.toLowerCase() === t.toLowerCase())
      if (byName) {
        info = byName
      } else {
        const dialect = detectDbDialect(t)
        const resolvedTarget =
          dialect === "sqlite" && t !== ":memory:" && !path.isAbsolute(t) ? path.resolve(workspaceRoot, t) : t
        info = { dialect, target: resolvedTarget, maskedTarget: maskDbUrl(resolvedTarget), source: "manual" }
      }
    } else {
      info = discoverDbConnections(workspaceRoot)[0]
    }

    if (!info) {
      return {
        ok: false,
        message: "No database URL found in .env / environment. Connect explicitly: `/db connect ./data.sqlite` or `/db connect postgres://...`",
      }
    }

    if (info.dialect === "sqlite") {
      try {
        this.sqlite = new BunSqliteDatabase(info.target, { create: true })
        this.connection = info
        return { ok: true, message: `Connected to SQLite (${info.maskedTarget}) [Read-Only GUARD active].` }
      } catch (err) {
        return { ok: false, message: `SQLite connection failed: ${err instanceof Error ? err.message : String(err)}` }
      }
    }

    // Check CLI client availability for Postgres/MySQL/Redis
    const cliBin = info.dialect === "postgres" ? "psql" : info.dialect === "mysql" ? "mysql" : "redis-cli"
    const found = resolveBinaryPath(cliBin)
    this.connection = info
    if (!found) {
      return {
        ok: true,
        message: `Registered ${info.dialect} (${info.maskedTarget}), but \`${cliBin}\` is not on PATH. Install \`${cliBin}\` to run live queries.`,
      }
    }
    return { ok: true, message: `Connected to ${info.dialect} (${info.maskedTarget}) via ${cliBin} [Read-Only GUARD active].` }
  }

  query(
    sql: string,
    options?: { readonly allowWrite?: boolean; readonly confirmDestructive?: boolean; readonly raw?: boolean; readonly maxRows?: number },
  ): DbQueryResult {
    if (!this.connection) {
      return { ok: false, columns: [], rows: [], rowCount: 0, truncated: false, formatted: "", message: "Not connected. Run `/db connect <url|file>` first." }
    }
    const guard = validateDbStatement(sql, this.connection.dialect, options)
    if (!guard.allowed) {
      return {
        ok: false,
        blockedByGuard: true,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        formatted: "",
        message: guard.reason,
      }
    }

    const maxRows = Math.min(options?.maxRows ?? DB_MAX_QUERY_ROWS, DB_MAX_QUERY_ROWS)

    if (this.connection.dialect === "sqlite" && this.sqlite) {
      try {
        const stmt = this.sqlite.query(sql)
        const all = stmt.all() as Record<string, unknown>[]
        const truncated = all.length > maxRows
        const sliced = truncated ? all.slice(0, maxRows) : all
        const columns = sliced.length > 0 ? Object.keys(sliced[0]!) : []
        const formatted = formatRowsTable(columns, sliced, Boolean(options?.raw))
        return {
          ok: true,
          columns,
          rows: sliced,
          rowCount: sliced.length,
          truncated,
          formatted,
          message: `${sliced.length} row(s)${truncated ? ` (truncated to ${maxRows})` : ""}.`,
        }
      } catch (err) {
        return {
          ok: false,
          columns: [],
          rows: [],
          rowCount: 0,
          truncated: false,
          formatted: "",
          message: `SQLite error: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
    }

    // CLI adapter for Postgres / MySQL / Redis
    const dialect = this.connection.dialect
    const bin = dialect === "postgres" ? "psql" : dialect === "mysql" ? "mysql" : "redis-cli"
    const resolvedBin = resolveBinaryPath(bin)
    if (!resolvedBin) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        formatted: "",
        message: `Client binary \`${bin}\` not found on PATH for ${dialect}.`,
      }
    }

    let args: string[]
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (dialect === "postgres") {
      args = [this.connection.target, "-c", sql, "--pset=pager=off"]
    } else if (dialect === "redis") {
      args = ["-u", this.connection.target, ...sql.trim().split(/\s+/)]
    } else {
      args = ["-e", sql]
      try {
        const u = new URL(this.connection.target)
        if (u.hostname) args.unshift("-h", u.hostname)
        if (u.port) args.unshift("-P", u.port)
        if (u.username) args.unshift("-u", decodeURIComponent(u.username))
        if (u.password) env.MYSQL_PWD = decodeURIComponent(u.password)
        const dbName = u.pathname.replace(/^\//, "")
        if (dbName) args.push(dbName)
      } catch {
        // fallback to default args
      }
    }
    const res = spawnSync(resolvedBin, args, { encoding: "utf8", timeout: DB_QUERY_TIMEOUT_MS, env, shell: false })
    if (res.status !== 0) {
      return {
        ok: false,
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        formatted: "",
        message: `${bin} error: ${(res.stderr || res.stdout).trim().slice(0, 300)}`,
      }
    }
    const out = (res.stdout || "").trim().slice(0, 4000)
    return {
      ok: true,
      columns: ["output"],
      rows: [{ output: out }],
      rowCount: 1,
      truncated: false,
      formatted: out,
      message: `Executed via ${bin}.`,
    }
  }

  listTables(): { readonly ok: boolean; readonly tables: Array<{ readonly name: string; readonly approxRows: number }>; readonly message: string } {
    if (!this.connection) return { ok: false, tables: [], message: "Not connected to any database." }
    if (this.connection.dialect === "sqlite" && this.sqlite) {
      const rows = this.sqlite
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as Array<{ name: string }>
      const tables = rows.map((r) => {
        const safeName = r.name.replace(/"/g, '""')
        const cnt = (this.sqlite!.query(`SELECT COUNT(*) AS c FROM "${safeName}"`).get() as { c: number } | null)?.c ?? 0
        return { name: r.name, approxRows: cnt }
      })
      const msg =
        tables.length === 0
          ? "No user tables found."
          : tables.map((t) => `  ${t.name.padEnd(28)} (~${t.approxRows} rows)`).join("\n")
      return { ok: true, tables, message: `Tables (${tables.length}):\n${msg}` }
    }
    const q = this.connection.dialect === "postgres"
      ? "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
      : "SHOW TABLES"
    const res = this.query(q)
    return { ok: res.ok, tables: [], message: res.ok ? res.formatted : res.message }
  }

  inspectSchema(tableName?: string): { readonly ok: boolean; readonly schema: string; readonly estimatedTokens: number } {
    if (!this.connection) return { ok: false, schema: "Not connected to any database.", estimatedTokens: 0 }
    if (this.connection.dialect === "sqlite" && this.sqlite) {
      const targetTables = tableName
        ? [tableName]
        : (
            this.sqlite
              .query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
              .all() as Array<{ name: string }>
          ).map((r) => r.name)

      const parts: string[] = [`# DB Schema (${this.connection.maskedTarget})`]
      for (const tbl of targetTables) {
        const safe = tbl.replace(/"/g, '""')
        const cols = this.sqlite.query(`PRAGMA table_info("${safe}")`).all() as Array<{
          name: string
          type: string
          notnull: number
          pk: number
        }>
        const fks = this.sqlite.query(`PRAGMA foreign_key_list("${safe}")`).all() as Array<{
          from: string
          table: string
          to: string
        }>
        const fkMap = new Map(fks.map((fk) => [fk.from, `FK->${fk.table}.${fk.to}`]))
        const colDefs = cols.map((c) => {
          const flags = [c.pk ? "PK" : "", c.notnull ? "NOT NULL" : "NULL", fkMap.get(c.name) ?? ""].filter(Boolean).join(" ")
          return `${c.name}: ${c.type || "ANY"}${flags ? ` (${flags})` : ""}`
        })
        parts.push(`- ${tbl}: ${colDefs.join(", ")}`)
      }
      const maxChars = DB_MAX_SCHEMA_TOKENS * 4
      let schema = parts.join("\n")
      if (schema.length > maxChars) schema = `${schema.slice(0, maxChars - 24)}\n... [schema truncated]`
      return { ok: true, schema, estimatedTokens: Math.ceil(schema.length / 4) }
    }

    const q = tableName ? `DESCRIBE ${tableName}` : "SHOW TABLES"
    const res = this.query(q)
    const schema = res.ok ? res.formatted.slice(0, DB_MAX_SCHEMA_TOKENS * 4) : res.message
    return { ok: res.ok, schema, estimatedTokens: Math.ceil(schema.length / 4) }
  }

  sampleTable(tableName: string, limit = 10, raw = false): DbQueryResult {
    const safeLimit = Math.max(1, Math.min(limit, DB_MAX_SAMPLE_ROWS))
    const safeIdent = tableName.replace(/[^A-Za-z0-9_]/g, "")
    if (!safeIdent) {
      return { ok: false, columns: [], rows: [], rowCount: 0, truncated: false, formatted: "", message: "Invalid table name." }
    }
    return this.query(`SELECT * FROM "${safeIdent}" LIMIT ${safeLimit}`, { raw, maxRows: safeLimit })
  }

  disconnect(): void {
    if (this.sqlite) {
      try {
        this.sqlite.close()
      } catch {
        // ignore
      }
      this.sqlite = null
    }
    this.connection = null
  }
}

let singleton: DbInspectorManager | null = null
let exitHook = false

export function getDbInspector(): DbInspectorManager {
  if (!singleton) {
    singleton = new DbInspectorManager()
    if (!exitHook) {
      exitHook = true
      process.once("exit", () => singleton?.disconnect())
    }
  }
  return singleton
}

export function detectDbCapabilities(): { readonly sqliteBuiltin: boolean; readonly clients: readonly string[] } {
  const clients: string[] = []
  for (const bin of ["psql", "mysql", "redis-cli", "sqlite3"]) {
    if (resolveBinaryPath(bin)) clients.push(bin)
  }
  return { sqliteBuiltin: true, clients }
}
