import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  ErrorDeduplicator,
  LiveServerManager,
  MAX_AUTO_FIX_ATTEMPTS,
  RingLogBuffer,
  buildLiveAutoFixPrompt,
  detectDevCommand,
  detectPortFromOutput,
  formatLiveStatusBadge,
  parseRuntimeError,
  stripAnsi,
} from "../../src/mitsu/live.js"

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe("Block 1: /live dev-server watcher & auto-fix loop", () => {
  test("auto-detects dev command from MITSU.md, package.json, pyproject.toml, and go.mod", () => {
    const dir1 = makeTempDir("mitsu-live-md-")
    fs.writeFileSync(path.join(dir1, "MITSU.md"), "# Project\nDEV_CMD: `bun run dev --port 4000`\n")
    expect(detectDevCommand(dir1)).toBe("bun run dev --port 4000")

    const dir2 = makeTempDir("mitsu-live-pkg-")
    fs.writeFileSync(path.join(dir2, "bun.lock"), "")
    fs.writeFileSync(
      path.join(dir2, "package.json"),
      JSON.stringify({ scripts: { dev: "vite", start: "node index.js" } }),
    )
    expect(detectDevCommand(dir2)).toBe("bun run dev")

    const dir3 = makeTempDir("mitsu-live-py-")
    fs.writeFileSync(path.join(dir3, "pyproject.toml"), '[project]\ndependencies = ["fastapi", "uvicorn"]\n')
    expect(detectDevCommand(dir3)).toBe("uvicorn main:app --reload")

    const dir4 = makeTempDir("mitsu-live-go-")
    fs.writeFileSync(path.join(dir4, "go.mod"), "module example.com/app\n\ngo 1.22\n")
    expect(detectDevCommand(dir4)).toBe("go run .")

    for (const d of [dir1, dir2, dir3, dir4]) fs.rmSync(d, { recursive: true, force: true })
  })

  test("strips ANSI codes, bounds ring buffer, and detects port", () => {
    const ansi = "\x1b[32mReady\x1b[0m at \x1b[36mhttp://localhost:5173\x1b[0m"
    expect(stripAnsi(ansi)).toBe("Ready at http://localhost:5173")
    expect(detectPortFromOutput(ansi)).toBe(5173)

    const buf = new RingLogBuffer(20)
    for (let i = 0; i < 50; i++) buf.push(`line-${i}\n`)
    expect(buf.size).toBe(20)
    expect(buf.getLines()[0]).toBe("line-30")
    expect(buf.getLines()[19]).toBe("line-49")
  })

  test("parses TS/JS, bundler, Python, and Go errors with file/line extraction", () => {
    const tsErr = parseRuntimeError(
      "\x1b[31msrc/app.ts(42,10): error TS2304: Cannot find name 'fooBar'.\x1b[0m",
    )
    expect(tsErr).not.toBeNull()
    expect(tsErr!.language).toBe("ts-js")
    expect(tsErr!.locations[0]).toEqual({ file: "src/app.ts", line: 42, column: 10 })

    const pyErr = parseRuntimeError(
      'Traceback (most recent call last):\n  File "app/server.py", line 18, in handle\n    return x / 0\nZeroDivisionError: division by zero',
    )
    expect(pyErr).not.toBeNull()
    expect(pyErr!.language).toBe("python")
    expect(pyErr!.summary).toContain("ZeroDivisionError")
    expect(pyErr!.locations[0]).toEqual({ file: "app/server.py", line: 18, column: undefined })

    const goErr = parseRuntimeError("./main.go:27:9: undefined: handlerFunc")
    expect(goErr).not.toBeNull()
    expect(goErr!.language).toBe("go")
    expect(goErr!.locations[0]).toEqual({ file: "./main.go", line: 27, column: 9 })

    const viteErr = parseRuntimeError("[vite] Internal server error: Failed to resolve import './missing' from src/main.tsx:3:1")
    expect(viteErr).not.toBeNull()
    expect(viteErr!.language).toBe("bundler")
  })

  test("deduplicates errors within debounce window and enforces max 3 auto-fix attempts", () => {
    const dedup = new ErrorDeduplicator(1500, MAX_AUTO_FIX_ATTEMPTS)
    const e1 = parseRuntimeError("src/a.ts:10:2: TypeError: x is not a function", 1000)!
    const r1 = dedup.record(e1)
    expect(r1.shouldAutoFix).toBe(true)
    expect(r1.attempts).toBe(1)

    // Within 1.5s debounce window -> ignored
    const e1Dup = parseRuntimeError("src/a.ts:10:2: TypeError: x is not a function", 1800)!
    const rDup = dedup.record(e1Dup)
    expect(rDup.debounced).toBe(true)
    expect(rDup.shouldAutoFix).toBe(false)

    // After debounce -> attempt 2, attempt 3, then capped at 3
    expect(dedup.record(parseRuntimeError("src/a.ts:10:2: TypeError: x is not a function", 3000)!).attempts).toBe(2)
    expect(dedup.record(parseRuntimeError("src/a.ts:10:2: TypeError: x is not a function", 5000)!).attempts).toBe(3)
    const r4 = dedup.record(parseRuntimeError("src/a.ts:10:2: TypeError: x is not a function", 7000)!)
    expect(r4.limitReached).toBe(true)
    expect(r4.shouldAutoFix).toBe(false)
  })

  test("starts background process, captures logs/port/error, builds auto-fix prompt, and cleans up on stop", async () => {
    const dir = makeTempDir("mitsu-live-run-")
    fs.writeFileSync(path.join(dir, "index.ts"), "export function greet() {\n  return brokenVar\n}\n")

    const mgr = new LiveServerManager(dir)
    const seenErrors: string[] = []

    const started = mgr.start({
      cwd: dir,
      command: `node -e "console.log('Listening on http://localhost:3456'); console.error('ReferenceError: brokenVar is not defined at index.ts:2:10'); setTimeout(() => {}, 10000);"`,
      debounceMs: 50,
      onError: (err) => {
        seenErrors.push(err.summary)
      },
    })
    expect(started.status).toBe("running")
    expect(started.pid).not.toBeNull()

    await new Promise((r) => setTimeout(r, 350))

    const state = mgr.getState()
    expect(state.port).toBe(3456)
    expect(state.status).toBe("error")
    expect(formatLiveStatusBadge(state)).toBe("LIVE: error :3456")
    expect(seenErrors.length).toBeGreaterThanOrEqual(1)

    const prompt = await buildLiveAutoFixPrompt(dir, state.lastError!)
    expect(prompt).toContain("[LIVE AUTO-FIX")
    expect(prompt).toContain("index.ts")

    const stopped = mgr.stop()
    expect(stopped.status).toBe("stopped")
    expect(stopped.pid).toBeNull()
    expect(formatLiveStatusBadge(stopped)).toBeNull()

    fs.rmSync(dir, { recursive: true, force: true })
  })
})
