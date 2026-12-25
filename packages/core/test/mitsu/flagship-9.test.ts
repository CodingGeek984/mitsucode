import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { SystemPart, type ToolDefinition } from "@mitsucode/ai/effect"
import {
  formatMissingBrowserHint,
  parseCdpEvent,
  PeekEventRingBuffer,
  resolvePeekUrlFromLive,
} from "@mitsucode/core/mitsu/peek"
import {
  attachImageFromPath,
  buildMultimodalImagePart,
  checkVisionSupport,
  detectClipboardImageTool,
  detectImageMagic,
  MAX_IMAGE_ATTACHMENT_BYTES,
  parseImageDimensions,
  stageImageAttachment,
} from "@mitsucode/core/mitsu/clipboard-attach"
import { compactFailedCiLog, MAX_CI_LOG_TOKENS, preparePullRequest } from "@mitsucode/core/mitsu/ci-pr"
import {
  addMemoryRule,
  buildProjectMemoryBlock,
  detectPreferenceRule,
  executeMemoryCommand,
  LOW_TPM_MEMORY_TOKENS,
  MAX_MEMORY_TOKENS,
  maybeAutoCaptureMemory,
} from "@mitsucode/core/mitsu/memory"
import { LocalProxyManager } from "@mitsucode/core/mitsu/proxy"
import { runFuzzer } from "@mitsucode/core/mitsu/fuzz"
import { analyzeBinaryFile, computeByteEntropy } from "@mitsucode/core/mitsu/rev"
import {
  compareSemver,
  computeSha256Hex,
  isRunningInDevSourceMode,
  replaceBinaryAtomically,
  resolveReleaseArtifact,
  verifyArtifactChecksum,
} from "@mitsucode/core/mitsu/updater"
import { LazyMcpManager } from "@mitsucode/core/mitsu/lazy-mcp"
import { applyCompactPayload, estimatePayloadTokens, filterToolsForMode } from "@mitsucode/core/mitsu/tool-scoping"
import { loadFindings } from "@mitsucode/core/mitsu/findings-store"

function makeMinimalPng(width = 1280, height = 720): Uint8Array {
  const buf = Buffer.alloc(32, 0)
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  // IHDR length + type + width + height
  buf.writeUInt32BE(13, 8)
  buf.write("IHDR", 12, "ascii")
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return new Uint8Array(buf)
}

function makeSyntheticElf64(): Buffer {
  // Minimal valid ELF64 LE EXEC with 1 PT_GNU_STACK (RWE -> NX off) and 2 sections: .text (low entropy) + .packed (high entropy)
  const ehdrSize = 64
  const phoff = 64
  const phentsize = 56
  const phnum = 1
  const textOff = 256
  const textData = Buffer.from(
    "UPX! https://example.internal/c2 flag{mitsu_rev_ok} system /bin/sh 10.0.0.42 " + "A".repeat(200),
    "utf8",
  )
  const packedOff = 1024
  const packedData = crypto.randomBytes(2048) // entropy > 7.5
  const shstrOff = 4096
  const shstr = Buffer.from("\0.text\0.packed\0.shstrtab\0", "utf8")
  const shoff = 4608
  const shentsize = 64
  const shnum = 4

  const totalSize = shoff + shnum * shentsize
  const buf = Buffer.alloc(totalSize, 0)

  // ELF header
  buf[0] = 0x7f
  buf.write("ELF", 1, "ascii")
  buf[4] = 2 // 64-bit
  buf[5] = 1 // LE
  buf[6] = 1 // version
  buf.writeUInt16LE(2, 16) // ET_EXEC (PIE = false)
  buf.writeUInt16LE(62, 18) // EM_X86_64
  buf.writeUInt32LE(1, 20)
  buf.writeBigUInt64LE(0x401000n, 24) // entry
  buf.writeBigUInt64LE(BigInt(phoff), 32)
  buf.writeBigUInt64LE(BigInt(shoff), 40)
  buf.writeUInt16LE(ehdrSize, 52)
  buf.writeUInt16LE(phentsize, 54)
  buf.writeUInt16LE(phnum, 56)
  buf.writeUInt16LE(shentsize, 58)
  buf.writeUInt16LE(shnum, 60)
  buf.writeUInt16LE(3, 62) // shstrndx = 3

  // Program header 0: PT_GNU_STACK with PF_R|PF_W|PF_X (0x7 -> NX disabled)
  buf.writeUInt32LE(0x6474e551, phoff)
  buf.writeUInt32LE(0x7, phoff + 4)

  // Section payloads
  textData.copy(buf, textOff)
  packedData.copy(buf, packedOff)
  shstr.copy(buf, shstrOff)

  const writeSec = (idx: number, nameOff: number, type: number, offset: number, size: number) => {
    const o = shoff + idx * shentsize
    buf.writeUInt32LE(nameOff, o)
    buf.writeUInt32LE(type, o + 4)
    buf.writeBigUInt64LE(BigInt(offset), o + 24)
    buf.writeBigUInt64LE(BigInt(size), o + 32)
  }
  writeSec(1, 1, 1, textOff, textData.length) // .text
  writeSec(2, 7, 1, packedOff, packedData.length) // .packed
  writeSec(3, 15, 3, shstrOff, shstr.length) // .shstrtab
  return buf
}

function makeSyntheticPe64(): Buffer {
  const buf = Buffer.alloc(1024, 0)
  buf.write("MZ", 0, "ascii")
  const peOff = 0x80
  buf.writeUInt32LE(peOff, 0x3c)
  buf.write("PE\0\0", peOff, "ascii")
  buf.writeUInt16LE(0x8664, peOff + 4) // x86_64
  buf.writeUInt16LE(1, peOff + 6) // 1 section
  buf.writeUInt16LE(0xf0, peOff + 20) // optSize
  buf.writeUInt16LE(0x0002, peOff + 22) // EXE
  const optOff = peOff + 24
  buf.writeUInt16LE(0x20b, optOff) // PE32+
  buf.writeUInt32LE(0x1000, optOff + 16) // entry
  buf.writeUInt16LE(0x0040 | 0x0100, optOff + 70) // ASLR + DEP
  const secOff = optOff + 0xf0
  buf.write(".text\0\0\0", secOff, "ascii")
  buf.writeUInt32LE(0x1000, secOff + 12)
  buf.writeUInt32LE(128, secOff + 16)
  buf.writeUInt32LE(512, secOff + 20)
  buf.write("KERNEL32.dll VirtualAlloc ", 512, "ascii")
  return buf
}

describe("MitsuCode v1.0.0 — 9 Flagship Features", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-flagship9-"))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // FEATURE 1: /peek
  test("1. /peek: parses & deduplicates CDP console/network events, resolves URL, handles missing browser gracefully", () => {
    const ring = new PeekEventRingBuffer(150)
    const consoleEvt = parseCdpEvent({
      method: "Runtime.consoleAPICalled",
      params: {
        type: "error",
        args: [{ value: "\x1b[31mTypeError: cannot read x\x1b[0m" }],
        stackTrace: { callFrames: [{ url: "http://localhost:5173/src/App.tsx", lineNumber: 41, columnNumber: 9 }] },
      },
    })
    expect(consoleEvt).not.toBeNull()
    const e1 = ring.push(consoleEvt!)
    const e2 = ring.push(consoleEvt!)
    expect(e1.message).toBe("TypeError: cannot read x")
    expect(e2.count).toBe(2)
    expect(ring.size).toBe(1)

    const netEvt = parseCdpEvent({
      method: "Network.responseReceived",
      params: { response: { status: 500, statusText: "Internal Server Error", url: "http://localhost:5173/api/users" } },
    })
    expect(netEvt?.kind).toBe("network.error")
    ring.push(netEvt!)
    expect(ring.list("network").length).toBe(1)
    expect(ring.list("console").length).toBe(1)

    expect(resolvePeekUrlFromLive("5173")).toBe("http://127.0.0.1:5173")
    expect(formatMissingBrowserHint("linux")).toContain("Chromium")
    expect(formatMissingBrowserHint("darwin")).toContain("Chrome")
    expect(formatMissingBrowserHint("win32")).toContain("Edge")
  })

  // FEATURE 2: ctrl+v & /attach
  test("2. ctrl+v & /attach: OS clipboard detection, PNG magic/dims, 5MB limit, multimodal part, vision warning", () => {
    const wayland = detectClipboardImageTool({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-0" },
      resolveBin: (b) => (b === "wl-paste" ? "/usr/bin/wl-paste" : undefined),
    })
    expect(wayland.tool).toBe("wl-paste")

    const x11 = detectClipboardImageTool({
      platform: "linux",
      env: { DISPLAY: ":0" },
      resolveBin: (b) => (b === "xclip" ? "/usr/bin/xclip" : undefined),
    })
    expect(x11.tool).toBe("xclip")

    const mac = detectClipboardImageTool({
      platform: "darwin",
      env: {},
      resolveBin: (b) => (b === "osascript" ? "/usr/bin/osascript" : undefined),
    })
    expect(mac.tool).toBe("osascript")

    const win = detectClipboardImageTool({
      platform: "win32",
      env: {},
      resolveBin: (b) => (b === "powershell.exe" ? "C:\\Windows\\System32\\powershell.exe" : undefined),
    })
    expect(win.available).toBe(true)

    const png = makeMinimalPng(1280, 720)
    expect(detectImageMagic(png)).toBe("image/png")
    expect(parseImageDimensions(png, "image/png")).toEqual({ width: 1280, height: 720 })

    const staged = stageImageAttachment({ bytes: png, workspaceRoot: tmpDir, existingCount: 0 })
    expect(staged.ok).toBe(true)
    if (staged.ok) {
      expect(staged.attachment.chipLabel).toContain("[IMG #1: 1280x720")
      const part = buildMultimodalImagePart(staged.attachment)
      expect(part.mediaType).toBe("image/png")
      expect(part.url.startsWith("data:image/png;base64,")).toBe(true)

      // /attach <path>
      const fromPath = attachImageFromPath(staged.attachment.path, { workspaceRoot: tmpDir, existingCount: 1 })
      expect(fromPath.ok).toBe(true)
    }

    // Reject oversized image (> 5 MB)
    const oversized = new Uint8Array(MAX_IMAGE_ATTACHMENT_BYTES + 10)
    oversized.set(png, 0)
    const rejected = stageImageAttachment({ bytes: oversized, workspaceRoot: tmpDir })
    expect(rejected.ok).toBe(false)

    // Vision warning for non-vision model
    const warn = checkVisionSupport({
      providerID: "groq",
      id: "llama-3.3-70b-versatile",
      capabilities: { input: { image: false } },
    })
    expect(warn.supported).toBe(false)
    expect(warn.warning).toContain("/models")
  })

  // FEATURE 3: /ci-fix & /pr
  test("3. /ci-fix & /pr: compacts CI logs <= 1500 tokens, blocks /pr on leaked secret, falls back without gh", () => {
    const hugeLog = Array.from({ length: 400 }, (_, i) =>
      `test\tRun\t2026-12-25T10:00:00.000Z \x1b[31mError line ${i}: AssertionError expected true to be false\x1b[0m`,
    ).join("\n")
    const compacted = compactFailedCiLog(hugeLog)
    expect(compacted.estimatedTokens).toBeLessThanOrEqual(MAX_CI_LOG_TOKENS)
    expect(compacted.text).not.toContain("\x1b[31m")
    expect(compacted.text).not.toContain("2026-12-25T10:00:00.000Z")

    // Prepare PR in a repo where changed file contains a leaked GitHub PAT -> GUARD blocks /pr
    const leakFile = path.join(tmpDir, "config.ts")
    fs.writeFileSync(leakFile, `export const token = "ghp_1234567890abcdef1234567890abcdef1234"\n`, "utf8")
    const blocked = preparePullRequest(tmpDir, "feat: add config", {
      resolveBin: () => undefined,
      spawnImpl: ((_bin: string, args: string[]) => {
        if (args[0] === "rev-parse") return { status: 0, stdout: "feat/test-branch\n", stderr: "" }
        if (args[0] === "diff" && args[1] === "--name-only") return { status: 0, stdout: "config.ts\n", stderr: "" }
        return { status: 0, stdout: "", stderr: "" }
      }) as unknown as typeof import("node:child_process").spawnSync,
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.blockedBySecrets).toBe(true)

    // Clean PR without gh -> generates Markdown fallback
    fs.writeFileSync(leakFile, `export const ok = true\n`, "utf8")
    const clean = preparePullRequest(tmpDir, "feat: clean change", {
      resolveBin: () => undefined,
      spawnImpl: ((_bin: string, args: string[]) => {
        if (args[0] === "rev-parse") return { status: 0, stdout: "feat/clean\n", stderr: "" }
        if (args[0] === "diff" && args[1] === "--name-only") return { status: 0, stdout: "config.ts\n", stderr: "" }
        if (args[0] === "log") return { status: 0, stdout: "abc1234 feat: clean change\n", stderr: "" }
        if (args[0] === "diff" && args[1] === "--stat") return { status: 0, stdout: " config.ts | 1 +\n", stderr: "" }
        return { status: 0, stdout: "", stderr: "" }
      }) as unknown as typeof import("node:child_process").spawnSync,
    })
    expect(clean.ok).toBe(true)
    expect(clean.canCreateWithGh).toBe(false)
    expect(clean.body).toContain("## Summary")
  })

  // FEATURE 4: /memory
  test("4. /memory: persists rules <= 300 tokens, blocks secrets, auto-captures RU & EN, trims in lowTpmMode", () => {
    const secretAttempt = addMemoryRule(tmpDir, "Use API key sk-proj-1234567890abcdefghijklmnop123456")
    expect(secretAttempt.ok).toBe(false)

    // Add many rules and confirm hard <= 300 token ceiling
    for (let i = 0; i < 20; i++) {
      addMemoryRule(tmpDir, `Project rule #${i}: always run bun test and keep TypeScript strict mode enabled in package ${i}`)
    }
    const show = executeMemoryCommand(tmpDir, "show")
    expect(show.state.estimatedTokens).toBeLessThanOrEqual(MAX_MEMORY_TOKENS)

    const lowTpmBlock = buildProjectMemoryBlock(tmpDir, { lowTpmMode: true })
    expect(lowTpmBlock).not.toBeNull()
    expect(Math.ceil(lowTpmBlock!.length / 4)).toBeLessThanOrEqual(LOW_TPM_MEMORY_TOKENS + 15)

    // Auto-capture heuristics (RU + EN)
    expect(detectPreferenceRule("Всегда используй bun вместо npm в этом репозитории.")).toContain("Всегда используй bun")
    expect(detectPreferenceRule("Never modify generated katana assets.")).toContain("Never modify generated katana assets")

    const cap = maybeAutoCaptureMemory(tmpDir, "Remember that this repo uses Effect v4.")
    expect(cap.captured).toBe(true)
  })

  // FEATURE 5: /proxy
  test("5. /proxy: proxies real HTTP server, detects passive vulns, replays with header diff, blocks external scope", async () => {
    const targetServer = http.createServer((req, res) => {
      const custom = req.headers["x-test-replay"]
      res.writeHead(custom ? 201 : 200, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "access-control-allow-credentials": "true",
        "set-cookie": "sid=abc123",
        "x-powered-by": "Express",
      })
      res.end(JSON.stringify({ ok: true, token: "ghp_1234567890abcdef1234567890abcdef1234", replayed: Boolean(custom) }))
    })
    await new Promise<void>((r) => targetServer.listen(0, "127.0.0.1", r))
    const targetPort = (targetServer.address() as { port: number }).port

    const proxy = new LocalProxyManager()
    try {
      const started = await proxy.start({ port: 0, workspaceRoot: tmpDir })
      expect(started.ok).toBe(true)
      const proxyPort = started.port!

      // Send HTTP request through proxy
      const proxiedStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: proxyPort,
            method: "GET",
            path: `http://127.0.0.1:${targetPort}/api/test`,
            headers: { host: `127.0.0.1:${targetPort}` },
          },
          (res) => {
            res.resume()
            res.on("end", () => resolve(res.statusCode ?? 0))
          },
        )
        req.on("error", reject)
        req.end()
      })
      expect(proxiedStatus).toBe(200)

      const logged = proxy.list()
      expect(logged.length).toBe(1)
      expect(logged[0]!.passiveFindings.length).toBeGreaterThanOrEqual(3)

      // Replay with modified header -> status 200 -> 201
      const replayed = await proxy.replay(logged[0]!.id, {
        headers: { "X-Test-Replay": "1" },
        workspaceRoot: tmpDir,
      })
      expect(replayed.ok).toBe(true)
      expect(replayed.statusBefore).toBe(200)
      expect(replayed.statusAfter).toBe(201)

      // External host replay outside /scope must be blocked
      ;(proxy as unknown as { exchanges: Array<Record<string, unknown>> }).exchanges.push({
        id: 999,
        timestamp: new Date().toISOString(),
        method: "GET",
        url: "https://external.example.com/secret",
        host: "external.example.com",
        status: 200,
        responseSize: 10,
        durationMs: 5,
        requestHeaders: {},
        requestBody: "",
        responseHeaders: {},
        responseBody: "",
        passiveFindings: [],
      })
      const blocked = await proxy.replay(999, { workspaceRoot: tmpDir })
      expect(blocked.ok).toBe(false)
      expect(blocked.blockedByScope).toBe(true)
    } finally {
      await proxy.stop()
      await new Promise<void>((r) => targetServer.close(() => r()))
    }
  })

  // FEATURE 6: /fuzz
  test("6. /fuzz: filters Soft-404 via auto-calibration, finds 2 hidden endpoints, records findings, blocks external scope", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/admin") {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("ADMIN_PANEL_SECRET_DATA_FOUND_HERE")
        return
      }
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end('{"status":"ok","service":"mitsu-test"}')
        return
      }
      // Fake Soft-404 (HTTP 200 catch-all SPA page)
      res.writeHead(200, { "content-type": "text/html" })
      res.end("<html><body><h1>Page Not Found</h1><p>This is a standard SPA fallback page.</p></body></html>")
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port

    const wlPath = path.join(tmpDir, "wl.txt")
    fs.writeFileSync(wlPath, "nonexistent1\nadmin\nnonexistent2\nhealth\nnonexistent3\n", "utf8")

    try {
      const res = await runFuzzer({
        url: `http://127.0.0.1:${port}/FUZZ`,
        wordlist: wlPath,
        concurrency: 5,
        workspaceRoot: tmpDir,
      })
      expect(res.ok).toBe(true)
      expect(res.filteredByCalibration).toBe(3)
      expect(res.hits.map((h) => h.word).sort()).toEqual(["admin", "health"])
      expect(loadFindings(tmpDir).length).toBe(2)

      // External domain outside /scope is blocked by GUARD
      const blocked = await runFuzzer({
        url: "https://unauthorized.example.org/FUZZ",
        wordlist: wlPath,
        workspaceRoot: tmpDir,
      })
      expect(blocked.ok).toBe(false)
      expect(blocked.blockedByScope).toBe(true)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  // FEATURE 7: /rev
  test("7. /rev: parses synthetic ELF64 & PE32+ binaries, computes Shannon entropy, detects UPX/flags/NX/PIE/ASLR", () => {
    const elfPath = path.join(tmpDir, "sample.elf")
    fs.writeFileSync(elfPath, makeSyntheticElf64())
    const elfReport = analyzeBinaryFile(elfPath, { workspaceRoot: tmpDir })
    expect(elfReport.format).toBe("ELF")
    expect(elfReport.bits).toBe(64)
    expect(elfReport.arch).toBe("x86_64")
    expect(elfReport.protections.pie).toBe(false)
    expect(elfReport.protections.nx).toBe(false)
    expect(elfReport.packers).toContain("UPX")
    expect(elfReport.strings.flags).toContain("flag{mitsu_rev_ok}")
    expect(elfReport.strings.urls).toContain("https://example.internal/c2")
    expect(elfReport.strings.dangerousApis).toContain("system")
    const textSec = elfReport.sections.find((s) => s.name === ".text")
    const packedSec = elfReport.sections.find((s) => s.name === ".packed")
    expect(textSec!.entropy).toBeLessThan(5.0)
    expect(packedSec!.entropy).toBeGreaterThan(7.2)
    expect(packedSec!.highEntropy).toBe(true)

    const pePath = path.join(tmpDir, "sample.exe")
    fs.writeFileSync(pePath, makeSyntheticPe64())
    const peReport = analyzeBinaryFile(pePath, { workspaceRoot: tmpDir })
    expect(peReport.format).toBe("PE")
    expect(peReport.bits).toBe(64)
    expect(peReport.arch).toBe("x86_64")
    expect(peReport.protections.aslr).toBe(true)
    expect(peReport.protections.dep).toBe(true)
    expect(peReport.imports).toContain("KERNEL32.dll")

    // Pure entropy sanity
    expect(computeByteEntropy(Buffer.from("AAAAAAAAAAAA"))).toBe(0)
  })

  // FEATURE 8: mitsucode update
  test("8. mitsucode update: semver compare, 5 OS/arch artifacts, SHA-256 verify, dev-mode guard, atomic replace", () => {
    expect(compareSemver("1.0.1", "1.0.0")).toBeGreaterThan(0)
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0)
    expect(compareSemver("0.9.9", "1.0.0")).toBeLessThan(0)

    expect(resolveReleaseArtifact("linux", "x64")?.archiveName).toBe("mitsucode-linux-x64.tar.gz")
    expect(resolveReleaseArtifact("linux", "arm64")?.archiveName).toBe("mitsucode-linux-arm64.tar.gz")
    expect(resolveReleaseArtifact("darwin", "x64")?.archiveName).toBe("mitsucode-darwin-x64.tar.gz")
    expect(resolveReleaseArtifact("darwin", "arm64")?.archiveName).toBe("mitsucode-darwin-arm64.tar.gz")
    expect(resolveReleaseArtifact("win32", "x64")?.archiveName).toBe("mitsucode-windows-x64.zip")

    const payload = Buffer.from("mitsucode-release-archive-bytes")
    const goodHash = computeSha256Hex(payload)
    const checksums = `${goodHash}  mitsucode-linux-x64.tar.gz\n`
    expect(verifyArtifactChecksum("mitsucode-linux-x64.tar.gz", payload, checksums).ok).toBe(true)
    expect(verifyArtifactChecksum("mitsucode-linux-x64.tar.gz", Buffer.from("tampered"), checksums).ok).toBe(false)

    expect(isRunningInDevSourceMode("/usr/bin/bun", ["bun", "packages/cli/src/index.ts"])).toBe(true)
    expect(isRunningInDevSourceMode("/usr/local/bin/mitsucode", ["mitsucode", "update"])).toBe(false)

    const targetBin = path.join(tmpDir, "mitsucode")
    const newBin = path.join(tmpDir, "mitsucode-new")
    fs.writeFileSync(targetBin, "old-bin", "utf8")
    fs.writeFileSync(newBin, "new-bin", "utf8")
    const replaced = replaceBinaryAtomically({ targetPath: targetBin, newBinaryPath: newBin, platform: "linux" })
    expect(replaced.ok).toBe(true)
    expect(fs.readFileSync(targetBin, "utf8")).toBe("new-bin")
  })

  // FEATURE 9: Lazy /mcp (stdio JSON-RPC + TPM-safe overhead)
  test("9. /mcp: real Bun stdio MCP server JSON-RPC cycle, 0 tokens when disconnected, < 250 tokens with 20 tools", async () => {
    const mockServerPath = path.join(tmpDir, "mock-mcp.ts")
    fs.writeFileSync(
      mockServerPath,
      `
const tools = Array.from({ length: 20 }, (_, i) => ({
  name: "tool_" + i,
  description: "Detailed mock MCP tool #" + i + " with long documentation to prove lazy loading avoids TPM bloat.",
  inputSchema: { type: "object", properties: { value: { type: "string", description: "Input parameter " + i } }, required: ["value"] },
}));
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools } }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECHO:" + JSON.stringify(msg.params.arguments) }] } }) + "\\n");
    }
  }
});
`,
      "utf8",
    )

    const mgr = new LazyMcpManager()
    // Disconnected: strictly 0 tokens and 0 meta-tools
    expect(mgr.buildCompactPromptIndex()).toBeNull()
    expect(mgr.getActiveMetaTools()).toEqual([])

    mgr.registerInMemory("mock", { type: "stdio", command: process.execPath, args: [mockServerPath], autoApprove: true })
    try {
      const conn = await mgr.connect("mock")
      expect(conn.ok).toBe(true)
      expect(conn.toolCount).toBe(20)

      // Lazy overhead with 20 tools must stay < 250 tokens
      const idx = mgr.buildCompactPromptIndex()!
      const metaTools = mgr.getActiveMetaTools()
      const overheadTokens = estimatePayloadTokens({
        system: [SystemPart.make(idx)],
        tools: metaTools,
      })
      expect(overheadTokens).toBeLessThan(250)

      // Describe + call
      const desc = mgr.describeTool("mock", "tool_7")
      expect(desc.ok).toBe(true)
      expect(desc.schema?.name).toBe("tool_7")

      const call = await mgr.callTool("mock", "tool_7", { value: "hello-mcp" })
      expect(call.ok).toBe(true)
      expect(call.message).toContain("hello-mcp")
    } finally {
      mgr.disconnect("mock")
    }
    expect(mgr.hasConnectedServers()).toBe(false)
    expect(mgr.buildCompactPromptIndex()).toBeNull()
  })

  // REGRESSION: Token budget in Vibe-Build + lowTpmMode on "привет"
  test("10. Token budget regression: Vibe-Build + lowTpmMode on 'привет' stays strictly < 4500 tokens", () => {
    const coreTools: ToolDefinition[] = ["read", "edit", "write", "glob", "grep", "shell", "todowrite", "question"].map(
      (name) => ({
        name,
        description: `Execute ${name} operation`,
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      }),
    )
    const scoped = filterToolsForMode(coreTools, { agentID: "build", recentUserText: "привет" })
    const compacted = applyCompactPayload({
      system: [SystemPart.make("You are MitsuCode, a local terminal AI agent.")],
      tools: scoped,
      agentID: "build",
      targetTokens: 4_500,
    })
    const totalWithGreeting = compacted.estimatedTokens + Math.ceil("привет".length / 4)
    expect(totalWithGreeting).toBeLessThan(4_500)
  })
})
