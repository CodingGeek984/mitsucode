import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  MAX_SYMBOL_MAP_TOKENS,
  buildSymbolMap,
  buildSymbolMapInstructions,
  clearSymbolMapCache,
  estimateTokens,
  extractSymbols,
  renderSymbolMapSlice,
  runMapCommand,
} from "../../src/mitsu/symbol-map.js"
import { pinFile } from "../../src/mitsu/context-pins.js"
import {
  applyBatchEdits,
  buildSprintPrompt,
  isSprintMode,
  runPostSprintChecks,
  setSprintMode,
  toggleSprintMode,
} from "../../src/mitsu/sprint.js"
import { SessionTurn } from "@mitsucode/util/session-turn"

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe("Block 1: Hyper-Dev Engine (/map, /sprint, batch edits, TTFT)", () => {
  test("extracts TS/JS, Python, Go, and Rust symbols including HTTP routes and entrypoints", () => {
    const tsSyms = extractSymbols(
      `
export interface UserConfig { name: string }
export class AuthService {}
export async function loginUser(id: string) {}
export const verifyToken = (t: string) => true
app.get("/api/health", handler)
router.post('/api/users', createUser)
`,
      "ts",
    )
    expect(tsSyms.map((s) => `${s.kind}:${s.name}`)).toEqual([
      "interface:UserConfig",
      "class:AuthService",
      "fn:loginUser",
      "fn:verifyToken",
      "route:GET /api/health",
      "route:POST /api/users",
    ])

    const pySyms = extractSymbols(
      `
class BillingEngine:
    pass
async def compute_invoice(x):
    return x
@app.get("/v1/status")
def status():
    return "ok"
if __name__ == "__main__":
    pass
`,
      "py",
    )
    expect(pySyms.some((s) => s.kind === "class" && s.name === "BillingEngine")).toBe(true)
    expect(pySyms.some((s) => s.kind === "fn" && s.name === "compute_invoice")).toBe(true)
    expect(pySyms.some((s) => s.kind === "route" && s.name === "GET /v1/status")).toBe(true)
    expect(pySyms.some((s) => s.kind === "entry" && s.name === "__main__")).toBe(true)

    const goSyms = extractSymbols(
      `
package main
type Server struct {}
type Handler interface {}
func StartServer() {}
func main() {
    http.HandleFunc("/metrics", metricsHandler)
}
`,
      "go",
    )
    expect(goSyms.some((s) => s.kind === "class" && s.name === "Server")).toBe(true)
    expect(goSyms.some((s) => s.kind === "interface" && s.name === "Handler")).toBe(true)
    expect(goSyms.some((s) => s.kind === "fn" && s.name === "StartServer")).toBe(true)
    expect(goSyms.some((s) => s.kind === "entry" && s.name === "main")).toBe(true)
    expect(goSyms.some((s) => s.kind === "route" && s.name === "/metrics")).toBe(true)

    const rsSyms = extractSymbols(
      `
pub struct Engine;
pub trait Runner {}
pub async fn run_job() {}
#[get("/health")]
fn health() {}
fn main() {}
`,
      "rs",
    )
    expect(rsSyms.some((s) => s.kind === "class" && s.name === "Engine")).toBe(true)
    expect(rsSyms.some((s) => s.kind === "trait" && s.name === "Runner")).toBe(true)
    expect(rsSyms.some((s) => s.kind === "fn" && s.name === "run_job")).toBe(true)
    expect(rsSyms.some((s) => s.kind === "route" && s.name === "GET /health")).toBe(true)
    expect(rsSyms.some((s) => s.kind === "entry" && s.name === "main")).toBe(true)
  })

  test("respects .gitignore, skips node_modules/dist/lockfiles/binaries, and caches by mtime", () => {
    const dir = makeTempDir("mitsu-map-cache-")
    clearSymbolMapCache(dir)
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "ignored_dir/\n*.gen.ts\n")
      fs.mkdirSync(path.join(dir, "src"), { recursive: true })
      fs.mkdirSync(path.join(dir, "ignored_dir"), { recursive: true })
      fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true })
      fs.mkdirSync(path.join(dir, "dist"), { recursive: true })

      const appFile = path.join(dir, "src/index.ts")
      fs.writeFileSync(appFile, "export function bootApp() { return 1 }\n")
      fs.writeFileSync(path.join(dir, "src/auto.gen.ts"), "export function ignoredGen() {}\n")
      fs.writeFileSync(path.join(dir, "ignored_dir/secret.ts"), "export function secretFn() {}\n")
      fs.writeFileSync(path.join(dir, "node_modules/pkg/index.js"), "export function depFn() {}\n")
      fs.writeFileSync(path.join(dir, "dist/out.js"), "export function distFn() {}\n")
      fs.writeFileSync(path.join(dir, "bun.lock"), "lockdata\n")
      fs.writeFileSync(path.join(dir, "src/bin.ts"), Buffer.from([0x65, 0x78, 0x00, 0x01]))

      const first = buildSymbolMap(dir)
      expect(first.files.map((f) => f.path)).toEqual(["src/index.ts"])
      expect(first.stats.cacheMisses).toBe(1)
      expect(first.stats.cacheHits).toBe(0)

      // Second call without modifying file -> cache hit
      const second = buildSymbolMap(dir)
      expect(second.stats.cacheHits).toBe(1)
      expect(second.stats.cacheMisses).toBe(0)

      // Modify file with newer mtime -> cache invalidation
      fs.writeFileSync(appFile, "export function bootApp() { return 2 }\nexport function shutdownApp() {}\n")
      const future = new Date(Date.now() + 5_000)
      fs.utimesSync(appFile, future, future)

      const third = buildSymbolMap(dir)
      expect(third.stats.cacheMisses).toBe(1)
      expect(third.files[0]?.symbols.map((s) => s.name)).toContain("shutdownApp")

      const cmdStats = runMapCommand(dir, "stats")
      expect(cmdStats.ok).toBe(true)
      expect(cmdStats.message).toContain("Total symbols:")

      const cmdRefresh = runMapCommand(dir, "refresh")
      expect(cmdRefresh.snapshot.stats.cacheMisses).toBe(1)
    } finally {
      clearSymbolMapCache(dir)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("enforces <= 1800 token budget and prioritizes /pin files", () => {
    const dir = makeTempDir("mitsu-map-budget-")
    clearSymbolMapCache(dir)
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true })
      for (let i = 0; i < 120; i++) {
        const lines: string[] = []
        for (let j = 0; j < 10; j++) {
          lines.push(`export function handler_${i}_${j}_long_symbol_name() {}`)
        }
        fs.writeFileSync(path.join(dir, `src/mod_${String(i).padStart(3, "0")}.ts`), lines.join("\n"))
      }
      // Pin the last file so it gets highest priority
      pinFile(dir, "src/mod_119.ts")

      const snap = buildSymbolMap(dir)
      const slice = renderSymbolMapSlice(snap.files, MAX_SYMBOL_MAP_TOKENS)
      expect(estimateTokens(slice)).toBeLessThanOrEqual(MAX_SYMBOL_MAP_TOKENS)
      expect(snap.files[0]?.path).toBe("src/mod_119.ts")
      expect(slice).toContain("src/mod_119.ts")

      const instructions = buildSymbolMapInstructions(dir)
      expect(instructions.length).toBeGreaterThan(0)
    } finally {
      clearSymbolMapCache(dir)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("multi_edit batch edits modify multiple independent files cleanly and enforce scope", async () => {
    const dir = makeTempDir("mitsu-batch-edit-")
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true })
      const f1 = path.join(dir, "src/a.ts")
      const f2 = path.join(dir, "src/b.ts")
      fs.writeFileSync(f1, "export const a = 1\nexport const a2 = 2\n")
      fs.writeFileSync(f2, "export const b = 'old'\n")

      const res = await applyBatchEdits(dir, [
        { path: "src/a.ts", oldString: "a = 1", newString: "a = 10" },
        { path: "src/a.ts", oldString: "a2 = 2", newString: "a2 = 20" },
        { path: "src/b.ts", oldString: "'old'", newString: "'new'" },
      ])

      expect(res.ok).toBe(true)
      expect(res.modifiedFiles.length).toBe(2)
      expect(fs.readFileSync(f1, "utf8")).toContain("a = 10")
      expect(fs.readFileSync(f1, "utf8")).toContain("a2 = 20")
      expect(fs.readFileSync(f2, "utf8")).toContain("'new'")

      // Scope protection: .env write should be blocked
      const blocked = await applyBatchEdits(dir, [
        { path: ".env", oldString: "A=1", newString: "A=2" },
      ])
      expect(blocked.ok).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("/sprint mode toggles, builds ultra-concise prompt, and runs post-sprint /scan + /verify", () => {
    const dir = makeTempDir("mitsu-sprint-")
    try {
      const key = `ses_${Date.now()}`
      expect(isSprintMode(key)).toBe(false)
      expect(toggleSprintMode(key)).toBe(true)
      expect(isSprintMode(key)).toBe(true)
      expect(setSprintMode(key, false)).toBe(false)

      const prompt = buildSprintPrompt("Add health endpoint")
      expect(prompt).toContain("SPRINT MODE")
      expect(prompt).toContain("multi_edit")
      expect(prompt).toContain("Add health endpoint")

      fs.mkdirSync(path.join(dir, "src"), { recursive: true })
      fs.writeFileSync(path.join(dir, "src/clean.ts"), "export const ok = true\n")
      const report = runPostSprintChecks(dir, ["src/clean.ts"])
      expect(report.ok).toBe(true)
      expect(report.summary).toContain("Sprint /scan: 0 finding(s)")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("SessionTurn.ttft and formatSpeedMetrics compute TTFT, duration, and tok/s", () => {
    const messages: SessionTurn.Message[] = [
      { id: "m1", type: "user", time: { created: 1000 } },
      {
        id: "m2",
        type: "assistant",
        time: { created: 1100, firstToken: 1900, streamed: 5300, completed: 5300 },
        tokens: { output: 129, reasoning: 0 },
      },
    ]
    const ttftMs = SessionTurn.ttft(messages, messages[1]!)
    const durationMs = SessionTurn.duration(messages, messages[1]!)
    const tps = SessionTurn.tokensPerSecond(messages, messages[1]!)

    expect(ttftMs).toBe(800)
    expect(durationMs).toBe(4300)
    expect(tps).toBeGreaterThan(30)

    const formatted = SessionTurn.formatSpeedMetrics({ ttftMs, durationMs, tokensPerSecond: tps })
    expect(formatted).toContain("TTFT 0.8s")
    expect(formatted).toContain("4.3s")
    expect(formatted).toContain("tok/s")
  })
})
