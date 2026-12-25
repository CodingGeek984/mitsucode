import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import type { ToolDefinition } from "@mitsucode/ai/effect"
import { resolveMitsuConfigDir, terminateProcessTree } from "./platform.js"

export const MCP_CALL_TIMEOUT_MS = 30_000
const MAX_STDERR_LINES = 60

export type McpServerTransport =
  | {
      readonly type: "stdio"
      readonly command: string
      readonly args?: readonly string[]
      readonly env?: Readonly<Record<string, string>>
      readonly autoApprove?: boolean
    }
  | {
      readonly type: "http"
      readonly url: string
      readonly headers?: Readonly<Record<string, string>>
      readonly autoApprove?: boolean
    }

export interface McpToolSchema {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
}

export interface McpServerStatus {
  readonly name: string
  readonly scope: "global" | "project"
  readonly transport: "stdio" | "http"
  readonly state: "disconnected" | "connected" | "error"
  readonly toolCount: number
  readonly error?: string
}

export interface McpConfigFile {
  readonly mcpServers: Record<string, McpServerTransport>
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void
  readonly reject: (err: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface ActiveStdioConnection {
  readonly kind: "stdio"
  readonly proc: ChildProcess
  readonly pending: Map<number, PendingRpc>
  readonly stderr: string[]
  buffer: string
  nextId: number
}

interface ActiveHttpConnection {
  readonly kind: "http"
  readonly url: string
  readonly headers: Record<string, string>
  nextId: number
}

type ActiveConnection = ActiveStdioConnection | ActiveHttpConnection

interface ServerRuntime {
  readonly name: string
  readonly scope: "global" | "project"
  readonly config: McpServerTransport
  state: "disconnected" | "connected" | "error"
  error?: string
  tools: McpToolSchema[]
  conn: ActiveConnection | null
}

export function interpolateEnvVars(input: string, env: NodeJS.ProcessEnv = process.env): string {
  return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => env[key] ?? "")
}

export function resolveGlobalMcpConfigPath(configDir?: string): string {
  return path.join(resolveMitsuConfigDir(configDir), "mcp.json")
}

export function resolveProjectMcpConfigPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsu", "mcp.json")
}

function readMcpServersFromFile(filePath: string): Record<string, McpServerTransport> {
  try {
    if (!fs.existsSync(filePath)) return {}
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { mcpServers?: Record<string, unknown> }
    const raw = parsed?.mcpServers
    if (!raw || typeof raw !== "object") return {}
    const out: Record<string, McpServerTransport> = {}
    for (const [name, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== "object") continue
      const obj = entry as Record<string, unknown>
      if (typeof obj.command === "string" && obj.command.trim()) {
        out[name] = {
          type: "stdio",
          command: obj.command.trim(),
          args: Array.isArray(obj.args) ? obj.args.map(String) : [],
          env: obj.env && typeof obj.env === "object" ? (obj.env as Record<string, string>) : undefined,
          autoApprove: Boolean(obj.autoApprove),
        }
      } else if (typeof obj.url === "string" && obj.url.trim()) {
        out[name] = {
          type: "http",
          url: obj.url.trim(),
          headers: obj.headers && typeof obj.headers === "object" ? (obj.headers as Record<string, string>) : undefined,
          autoApprove: Boolean(obj.autoApprove),
        }
      }
    }
    return out
  } catch {
    return {}
  }
}

export function loadMergedMcpConfigs(
  workspaceRoot = process.cwd(),
  configDir?: string,
): Array<{ readonly name: string; readonly scope: "global" | "project"; readonly config: McpServerTransport }> {
  const merged = new Map<string, { readonly name: string; readonly scope: "global" | "project"; readonly config: McpServerTransport }>()
  for (const [name, config] of Object.entries(readMcpServersFromFile(resolveGlobalMcpConfigPath(configDir)))) {
    merged.set(name, { name, scope: "global", config })
  }
  for (const [name, config] of Object.entries(readMcpServersFromFile(resolveProjectMcpConfigPath(workspaceRoot)))) {
    merged.set(name, { name, scope: "project", config })
  }
  return [...merged.values()]
}

export function saveMcpServerConfig(
  name: string,
  config: McpServerTransport,
  options?: { readonly workspaceRoot?: string; readonly configDir?: string; readonly global?: boolean },
): string {
  const filePath = options?.global
    ? resolveGlobalMcpConfigPath(options.configDir)
    : resolveProjectMcpConfigPath(options?.workspaceRoot ?? process.cwd())
  const existing = readMcpServersFromFile(filePath)
  existing[name] = config
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify({ mcpServers: existing }, null, 2)}\n`, "utf8")
  return filePath
}

export function removeMcpServerConfig(
  name: string,
  options?: { readonly workspaceRoot?: string; readonly configDir?: string },
): boolean {
  let removed = false
  for (const filePath of [
    resolveProjectMcpConfigPath(options?.workspaceRoot ?? process.cwd()),
    resolveGlobalMcpConfigPath(options?.configDir),
  ]) {
    const existing = readMcpServersFromFile(filePath)
    if (name in existing) {
      delete existing[name]
      fs.writeFileSync(filePath, `${JSON.stringify({ mcpServers: existing }, null, 2)}\n`, "utf8")
      removed = true
    }
  }
  return removed
}

/**
 * Compact meta-tools (~120 tokens total) exposed ONLY when at least one MCP server is connected.
 * Prevents dumping dozens of full MCP JSON schemas into every LLM request (TPM-safe).
 */
export const LAZY_MCP_META_TOOLS: readonly ToolDefinition[] = [
  {
    type: "tool",
    name: "mcp_describe",
    description: "Get full JSON inputSchema for a connected MCP server tool before calling it.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Connected MCP server name" },
        tool: { type: "string", description: "Tool name on that server" },
      },
      required: ["server", "tool"],
    },
  },
  {
    type: "tool",
    name: "mcp_call",
    description: "Invoke a tool on a connected MCP server with JSON arguments.",
    inputSchema: {
      type: "object",
      properties: {
        server: { type: "string", description: "Connected MCP server name" },
        tool: { type: "string", description: "Tool name" },
        args: { type: "object", description: "JSON arguments for the tool" },
      },
      required: ["server", "tool"],
    },
  },
]

export class LazyMcpManager {
  private readonly runtimes = new Map<string, ServerRuntime>()

  syncFromDisk(workspaceRoot = process.cwd(), configDir?: string): void {
    const entries = loadMergedMcpConfigs(workspaceRoot, configDir)
    const activeNames = new Set(entries.map((e) => e.name))
    for (const [name, rt] of this.runtimes) {
      if (!activeNames.has(name) && rt.state === "disconnected") {
        this.runtimes.delete(name)
      }
    }
    for (const entry of entries) {
      if (!this.runtimes.has(entry.name)) {
        this.runtimes.set(entry.name, {
          name: entry.name,
          scope: entry.scope,
          config: entry.config,
          state: "disconnected",
          tools: [],
          conn: null,
        })
      }
    }
  }

  registerInMemory(name: string, config: McpServerTransport, scope: "global" | "project" = "project"): void {
    const existing = this.runtimes.get(name)
    if (existing?.conn) this.disconnect(name)
    this.runtimes.set(name, { name, scope, config, state: "disconnected", tools: [], conn: null })
  }

  listServers(): readonly McpServerStatus[] {
    return [...this.runtimes.values()].map((rt) => ({
      name: rt.name,
      scope: rt.scope,
      transport: rt.config.type,
      state: rt.state,
      toolCount: rt.tools.length,
      error: rt.error,
    }))
  }

  listTools(serverName?: string): Array<{ readonly server: string; readonly tool: McpToolSchema }> {
    const out: Array<{ readonly server: string; readonly tool: McpToolSchema }> = []
    for (const rt of this.runtimes.values()) {
      if (serverName && rt.name !== serverName) continue
      if (rt.state !== "connected") continue
      for (const tool of rt.tools) {
        out.push({ server: rt.name, tool })
      }
    }
    return out
  }

  hasConnectedServers(): boolean {
    for (const rt of this.runtimes.values()) {
      if (rt.state === "connected") return true
    }
    return false
  }

  /**
   * Returns 0 tokens (null) when no MCP servers are connected.
   * When connected, returns a 1-2 line ultra-compact index naming only server + tool names.
   */
  buildCompactPromptIndex(): string | null {
    const connected = [...this.runtimes.values()].filter((rt) => rt.state === "connected" && rt.tools.length > 0)
    if (connected.length === 0) return null
    const parts = connected.map((rt) => `${rt.name}: ${rt.tools.map((t) => t.name).join(", ")}`)
    return `<mcp_index>Connected MCP tools (use mcp_describe then mcp_call): ${parts.join(" | ")}</mcp_index>`
  }

  getActiveMetaTools(): readonly ToolDefinition[] {
    return this.hasConnectedServers() ? LAZY_MCP_META_TOOLS : []
  }

  describeTool(server: string, toolName: string): { readonly ok: boolean; readonly schema?: McpToolSchema; readonly message: string } {
    const rt = this.runtimes.get(server)
    if (!rt || rt.state !== "connected") {
      return { ok: false, message: `MCP server '${server}' is not connected.` }
    }
    const found = rt.tools.find((t) => t.name === toolName)
    if (!found) {
      return { ok: false, message: `Tool '${toolName}' not found on MCP server '${server}'.` }
    }
    return {
      ok: true,
      schema: found,
      message: JSON.stringify(found, null, 2),
    }
  }

  private async rpcRequest(conn: ActiveConnection, method: string, params?: Record<string, unknown>, timeoutMs = MCP_CALL_TIMEOUT_MS): Promise<unknown> {
    const id = conn.nextId++
    const payload = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }

    if (conn.kind === "http") {
      const res = await fetch(conn.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...conn.headers,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`)
      const contentType = res.headers.get("content-type") ?? ""
      const text = await res.text()
      if (contentType.includes("text/event-stream")) {
        for (const line of text.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue
          const data = line.slice(5).trim()
          if (!data || data === "[DONE]") continue
          const parsed = JSON.parse(data) as { id?: number; result?: unknown; error?: { message?: string } }
          if (parsed.error) throw new Error(parsed.error.message ?? "MCP JSON-RPC error")
          if (parsed.result !== undefined) return parsed.result
        }
        throw new Error("MCP SSE stream ended without JSON-RPC result")
      }
      const json = JSON.parse(text) as { result?: unknown; error?: { message?: string } }
      if (json.error) throw new Error(json.error.message ?? "MCP JSON-RPC error")
      return json.result
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id)
        reject(new Error(`MCP RPC '${method}' timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      conn.pending.set(id, { resolve, reject, timer })
      try {
        conn.proc.stdin?.write(`${JSON.stringify(payload)}\n`)
      } catch (err) {
        clearTimeout(timer)
        conn.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private sendNotification(conn: ActiveConnection, method: string, params?: Record<string, unknown>): void {
    const payload = { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
    if (conn.kind === "stdio") {
      try {
        conn.proc.stdin?.write(`${JSON.stringify(payload)}\n`)
      } catch {
        // ignore
      }
    }
  }

  async connect(name: string): Promise<{ readonly ok: boolean; readonly toolCount: number; readonly message: string }> {
    const rt = this.runtimes.get(name)
    if (!rt) return { ok: false, toolCount: 0, message: `MCP server '${name}' is not configured.` }

    this.disconnect(name)

    try {
      let conn: ActiveConnection
      if (rt.config.type === "stdio") {
        const mergedEnv: NodeJS.ProcessEnv = { ...process.env }
        if (rt.config.env) {
          for (const [k, v] of Object.entries(rt.config.env)) {
            mergedEnv[k] = interpolateEnvVars(v, process.env)
          }
        }
        const proc = spawn(rt.config.command, [...(rt.config.args ?? [])], {
          stdio: ["pipe", "pipe", "pipe"],
          env: mergedEnv,
          detached: process.platform !== "win32",
          shell: false,
        })
        const stdioConn: ActiveStdioConnection = {
          kind: "stdio",
          proc,
          pending: new Map(),
          stderr: [],
          buffer: "",
          nextId: 1,
        }
        proc.stdout?.setEncoding("utf8")
        proc.stdout?.on("data", (chunk: string) => {
          stdioConn.buffer += chunk
          let idx: number
          while ((idx = stdioConn.buffer.indexOf("\n")) >= 0) {
            const line = stdioConn.buffer.slice(0, idx).trim()
            stdioConn.buffer = stdioConn.buffer.slice(idx + 1)
            if (!line) continue
            try {
              const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } }
              if (typeof msg.id === "number") {
                const entry = stdioConn.pending.get(msg.id)
                if (entry) {
                  clearTimeout(entry.timer)
                  stdioConn.pending.delete(msg.id)
                  if (msg.error) entry.reject(new Error(msg.error.message ?? "MCP error"))
                  else entry.resolve(msg.result)
                }
              }
            } catch {
              // ignore non-JSON stdout noise
            }
          }
        })
        proc.stderr?.setEncoding("utf8")
        proc.stderr?.on("data", (chunk: string) => {
          for (const line of chunk.split(/\r?\n/)) {
            if (!line.trim()) continue
            stdioConn.stderr.push(line)
            if (stdioConn.stderr.length > MAX_STDERR_LINES) stdioConn.stderr.shift()
          }
        })
        proc.on("exit", () => {
          for (const [, p] of stdioConn.pending) {
            clearTimeout(p.timer)
            p.reject(new Error(`MCP server '${name}' exited unexpectedly`))
          }
          stdioConn.pending.clear()
          if (rt.conn === stdioConn) {
            rt.conn = null
            if (rt.state === "connected") rt.state = "disconnected"
          }
        })
        conn = stdioConn
      } else {
        const headers: Record<string, string> = {}
        if (rt.config.headers) {
          for (const [k, v] of Object.entries(rt.config.headers)) {
            headers[k] = interpolateEnvVars(v, process.env)
          }
        }
        conn = { kind: "http", url: rt.config.url, headers, nextId: 1 }
      }

      rt.conn = conn
      await this.rpcRequest(conn, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "MitsuCode", version: "1.0.0" },
      })
      this.sendNotification(conn, "notifications/initialized")
      const toolsRes = (await this.rpcRequest(conn, "tools/list", {})) as { tools?: McpToolSchema[] } | undefined
      rt.tools = Array.isArray(toolsRes?.tools) ? toolsRes.tools : []
      rt.state = "connected"
      rt.error = undefined
      return {
        ok: true,
        toolCount: rt.tools.length,
        message: `Connected to MCP server '${name}' (${rt.tools.length} tool(s) indexed lazily).`,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.disconnect(name)
      rt.state = "error"
      rt.error = msg
      return { ok: false, toolCount: 0, message: `Failed to connect MCP server '${name}': ${msg}` }
    }
  }

  async callTool(
    server: string,
    tool: string,
    args: Record<string, unknown> = {},
    options?: { readonly guardApproved?: boolean },
  ): Promise<{ readonly ok: boolean; readonly result?: unknown; readonly guarded?: boolean; readonly message: string }> {
    const rt = this.runtimes.get(server)
    if (!rt || rt.state !== "connected" || !rt.conn) {
      return { ok: false, message: `MCP server '${server}' is not connected.` }
    }
    if (!rt.config.autoApprove && options?.guardApproved === false) {
      return {
        ok: false,
        guarded: true,
        message: `GUARD: MCP call ${server}.${tool} requires confirmation (or set autoApprove: true in mcp.json).`,
      }
    }
    try {
      const result = await this.rpcRequest(rt.conn, "tools/call", { name: tool, arguments: args })
      return {
        ok: true,
        result,
        message: typeof result === "string" ? result : JSON.stringify(result, null, 2),
      }
    } catch (err) {
      return { ok: false, message: `MCP call ${server}.${tool} failed: ${err instanceof Error ? err.message : String(err)}` }
    }
  }

  disconnect(name: string): boolean {
    const rt = this.runtimes.get(name)
    if (!rt) return false
    if (rt.conn?.kind === "stdio") {
      for (const [, p] of rt.conn.pending) {
        clearTimeout(p.timer)
        p.reject(new Error("MCP server disconnected"))
      }
      rt.conn.pending.clear()
      if (rt.conn.proc.pid) terminateProcessTree(rt.conn.proc.pid)
    }
    rt.conn = null
    rt.tools = []
    rt.state = "disconnected"
    return true
  }

  disconnectAll(): void {
    for (const name of this.runtimes.keys()) {
      this.disconnect(name)
    }
  }
}

let singleton: LazyMcpManager | null = null
let exitHook = false

export function getLazyMcpManager(): LazyMcpManager {
  if (!singleton) {
    singleton = new LazyMcpManager()
    if (!exitHook) {
      exitHook = true
      process.once("exit", () => {
        singleton?.disconnectAll()
      })
    }
  }
  return singleton
}
