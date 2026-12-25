import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { SystemPart, type ToolDefinition } from "@mitsucode/ai/effect"
import {
  cleanWhisperTranscript,
  clearVoiceRecorderCache,
  detectVoiceRecorder,
  formatVoiceStatus,
  loadVoiceConfig,
  mergeVoiceTranscript,
  repairWavHeaderIfNeeded,
  resolveEffectiveSttBackend,
  safeUnlinkTempAudio,
  saveVoiceConfig,
  transcribeAudioFile,
} from "@mitsucode/core/mitsu/voice"
import {
  computeContextBreakdown,
  estimateTurnCostUsd,
  formatCostReport,
  SessionCostTracker,
} from "@mitsucode/core/mitsu/cost"
import {
  MAX_HEADLESS_STDIN_BYTES,
  readBoundedStdin,
  runHeadlessPipe,
  stripAnsi,
} from "@mitsucode/core/mitsu/headless"
import { applyCompactPayload, filterToolsForMode } from "@mitsucode/core/mitsu/tool-scoping"

function createSyntheticWav(filePath: string): void {
  // Minimal valid 44-byte RIFF/WAVE header + 1600 bytes of 16-bit PCM silence (50ms @ 16kHz mono)
  const dataSize = 1600
  const buf = Buffer.alloc(44 + dataSize, 0)
  buf.write("RIFF", 0, "ascii")
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write("WAVE", 8, "ascii")
  buf.write("fmt ", 12, "ascii")
  buf.writeUInt32LE(16, 16) // PCM chunk size
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(16000, 24) // sample rate
  buf.writeUInt32LE(32000, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write("data", 36, "ascii")
  buf.writeUInt32LE(dataSize, 40)
  fs.writeFileSync(filePath, buf)
}

describe("MitsuCode Stage 3 — /voice, /cost, and Headless Unix-Pipes", () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-stage3-"))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  // FUNCTION 1: /voice
  test("1. /voice: Linux parecord/pw-record priority, WAV 0xFFFFFFFF repair, Groq-first STT, autosend=true default, hallucination filter", async () => {
    clearVoiceRecorderCache()
    // Recorder priority on Linux: parecord -> pw-record -> arecord -D default -> rec -> ffmpeg
    const linuxParecord = detectVoiceRecorder("linux", (b) =>
      b === "parecord" || b === "arecord" ? `/usr/bin/${b}` : null,
    )
    expect(linuxParecord?.tool).toBe("parecord")
    expect(linuxParecord?.args("/tmp/x.wav")).toContain("--file-format=wav")

    const linuxPw = detectVoiceRecorder("linux", (b) => (b === "pw-record" || b === "arecord" ? `/usr/bin/${b}` : null))
    expect(linuxPw?.tool).toBe("pw-record")

    const linuxArecord = detectVoiceRecorder("linux", (b) => (b === "arecord" ? "/usr/bin/arecord" : null))
    expect(linuxArecord?.tool).toBe("arecord")
    expect(linuxArecord?.args("/tmp/x.wav").slice(0, 2)).toEqual(["-D", "default"])

    const macRec = detectVoiceRecorder("darwin", (b) => (b === "rec" ? "/opt/homebrew/bin/rec" : null))
    expect(macRec?.tool).toBe("rec")
    const winPs = detectVoiceRecorder("win32", (b) => (b === "powershell" ? "C:\\Windows\\powershell.exe" : null))
    expect(winPs?.tool).toBe("powershell-winmm")

    // Speed-first auto STT priority: groq -> openai -> local -> none
    const fakeModel = path.join(tmpDir, "ggml-base.bin")
    fs.writeFileSync(fakeModel, "model")
    const autoGroqFirst = resolveEffectiveSttBackend({
      preferred: "auto",
      env: { WHISPER_MODEL_PATH: fakeModel, GROQ_API_KEY: "gsk_test", OPENAI_API_KEY: "sk-test" },
      whichFn: (b) => (b === "whisper-cli" ? "/usr/local/bin/whisper-cli" : null),
      configDir: tmpDir,
    })
    expect(autoGroqFirst.backend).toBe("groq")

    const autoOpenAiSecond = resolveEffectiveSttBackend({
      preferred: "auto",
      env: { WHISPER_MODEL_PATH: fakeModel, OPENAI_API_KEY: "sk-test" },
      whichFn: (b) => (b === "whisper-cli" ? "/usr/local/bin/whisper-cli" : null),
      configDir: tmpDir,
    })
    expect(autoOpenAiSecond.backend).toBe("openai")

    const autoLocalThird = resolveEffectiveSttBackend({
      preferred: "auto",
      env: { WHISPER_MODEL_PATH: fakeModel },
      whichFn: (b) => (b === "whisper-cli" ? "/usr/local/bin/whisper-cli" : null),
      configDir: tmpDir,
    })
    expect(autoLocalThird.backend).toBe("local")

    const autoNone = resolveEffectiveSttBackend({
      preferred: "auto",
      env: {},
      whichFn: () => null,
      configDir: tmpDir,
    })
    expect(autoNone.backend).toBe("none")
    expect(autoNone.reason).toContain("GROQ_API_KEY")

    // Default autosend=true + migration from legacy v1 config (autosend: false without configVersion)
    expect(loadVoiceConfig(tmpDir).autosend).toBe(true)
    fs.writeFileSync(path.join(tmpDir, "voice.json"), JSON.stringify({ backend: "auto", autosend: false, lang: "ru" }))
    expect(loadVoiceConfig(tmpDir).autosend).toBe(true)

    // Explicit v2 opt-out is respected
    saveVoiceConfig({ backend: "groq", autosend: false, lang: "ru" }, tmpDir)
    expect(loadVoiceConfig(tmpDir).autosend).toBe(false)
    saveVoiceConfig({ autosend: true }, tmpDir)
    expect(loadVoiceConfig(tmpDir).autosend).toBe(true)
    expect(formatVoiceStatus(tmpDir)).toContain("MitsuCode /voice Status")

    // Merge helper
    expect(mergeVoiceTranscript("", "исправь тест")).toBe("исправь тест")
    expect(mergeVoiceTranscript("в файле app.tsx", "исправь тест")).toBe("в файле app.tsx исправь тест")

    // Silence & hallucination cleanup
    expect(cleanWhisperTranscript("  [BLANK_AUDIO]  ")).toBe("")
    expect(cleanWhisperTranscript("Thank you.")).toBe("")
    expect(cleanWhisperTranscript("Спасибо за просмотр!")).toBe("")
    expect(cleanWhisperTranscript("Субтитры сделал DimaTorzok")).toBe("")
    expect(cleanWhisperTranscript("[музыка]")).toBe("")
    expect(cleanWhisperTranscript("...")).toBe("")
    expect(cleanWhisperTranscript(" [BLANK_AUDIO] Исправь баг в авторизации  ")).toBe("Исправь баг в авторизации")

    // Streaming WAV header repair (0xFFFFFFFF -> exact byte sizes)
    const wavPath = path.join(tmpDir, "sample.wav")
    createSyntheticWav(wavPath)
    const brokenWav = fs.readFileSync(wavPath)
    brokenWav.writeUInt32LE(0xffffffff, 4) // RIFF chunk size
    brokenWav.writeUInt32LE(0xffffffff, 40) // data chunk size
    fs.writeFileSync(wavPath, brokenWav)
    expect(repairWavHeaderIfNeeded(wavPath)).toBe(true)
    const repaired = fs.readFileSync(wavPath)
    expect(repaired.readUInt32LE(4)).toBe(repaired.length - 8)
    expect(repaired.readUInt32LE(40)).toBe(repaired.length - 44)

    // Mock Whisper HTTP server verifying multipart/form-data, Authorization, temperature=0, language, and deleteAfter cleanup
    let capturedAuth = ""
    let capturedBody = ""
    const srv = http.createServer((req, res) => {
      capturedAuth = req.headers.authorization ?? ""
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(Buffer.from(c)))
      req.on("end", () => {
        capturedBody = Buffer.concat(chunks).toString("latin1")
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ text: "[BLANK_AUDIO] добавь юнит тест для логина" }))
      })
    })
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
    const port = (srv.address() as { port: number }).port

    try {
      const tr = await transcribeAudioFile(wavPath, {
        backend: "groq",
        lang: "ru",
        env: { GROQ_API_KEY: "gsk_mock_secret_key" },
        groqEndpoint: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
        configDir: tmpDir,
        deleteAfter: true,
      })
      expect(tr.ok).toBe(true)
      expect(tr.silence).toBe(false)
      expect(tr.backend).toBe("groq")
      expect(tr.text).toBe("добавь юнит тест для логина")
      expect(capturedAuth).toBe("Bearer gsk_mock_secret_key")
      expect(capturedBody).toContain('name="model"')
      expect(capturedBody).toContain("whisper-large-v3-turbo")
      expect(capturedBody).toContain('name="temperature"')
      expect(capturedBody).toContain('name="language"')
      expect(capturedBody).toContain("ru")
      // Temp WAV must be deleted immediately after transcription
      expect(fs.existsSync(wavPath)).toBe(false)
    } finally {
      srv.close()
    }

    // Cancel cleanup helper
    const tmpCancel = path.join(tmpDir, "cancel.wav")
    createSyntheticWav(tmpCancel)
    safeUnlinkTempAudio(tmpCancel)
    expect(fs.existsSync(tmpCancel)).toBe(false)
  })

  // FUNCTION 2: /cost
  test("2. /cost: exact context breakdown sum, FREE/paid/unknown pricing, cache hit rate, TPM gauge, and soft budget", () => {
    const breakdown = computeContextBreakdown({
      systemTokens: 320,
      toolsTokens: 480,
      activeToolCount: 8,
      lowTpmMode: true,
      savedByLowTpmTokens: 1400,
      mapTokens: 600,
      pinnedTokens: 250,
      memoryTokens: 120,
      mcpTokens: 150,
      historyMessages: [
        { label: "user: fix auth", tokens: 80 },
        { label: "tool: npm test output", tokens: 950 },
      ],
      attachmentTokens: 200,
      contextLimit: 128_000,
      providerId: "groq",
      tpmLimit: 7_000,
    })

    const sum =
      breakdown.categories.system +
      breakdown.categories.tools +
      breakdown.categories.mapAndPins +
      breakdown.categories.memory +
      breakdown.categories.mcp +
      breakdown.categories.history +
      breakdown.categories.attachments
    expect(sum).toBe(breakdown.totalTokens)
    expect(breakdown.totalTokens).toBe(3150)
    expect(breakdown.heaviestItem?.label).toBe("tool: npm test output")
    expect(breakdown.tpmGauge.applicable).toBe(true)
    expect(breakdown.tpmGauge.status).toBe("SAFE")

    // TPM WARNING / EXCEEDED check
    const warnBreak = computeContextBreakdown({
      systemTokens: 1000,
      toolsTokens: 4500,
      activeToolCount: 20,
      providerId: "groq",
      tpmLimit: 7000,
    })
    expect(warnBreak.tpmGauge.status).toBe("WARNING")

    // Pricing: FREE, paid with cache, unknown n/a
    expect(estimateTurnCostUsd({ modelId: "qwen/qwen3:free", inputTokens: 10_000, outputTokens: 2_000 }).label).toBe("FREE")
    expect(estimateTurnCostUsd({ modelId: "llama3.2", providerId: "ollama", inputTokens: 10_000, outputTokens: 2_000 }).label).toBe("FREE")
    expect(estimateTurnCostUsd({ modelId: "custom-mystery-model-99", inputTokens: 10_000, outputTokens: 2_000 }).label).toBe("n/a")

    const tracker = new SessionCostTracker()
    tracker.setBudget(0.01)
    tracker.record({
      modelId: "claude-sonnet-4",
      agent: "vibe-build",
      inputTokens: 10_000,
      cachedInputTokens: 5_000,
      outputTokens: 1_000,
      ttftMs: 420,
      durationMs: 2_000,
    })
    const summary = tracker.getSummary()
    expect(summary.turns).toBe(1)
    expect(summary.cacheHitRatePercent).toBe(50)
    expect(summary.savedByCacheUsd).toBeGreaterThan(0)
    expect(summary.totalCostUsd).toBeGreaterThan(0.01)
    expect(summary.budgetExceeded).toBe(true)
    expect(summary.avgTtftMs).toBe(420)
    expect(summary.avgTokPerSec).toBe(500)

    const reportText = formatCostReport(breakdown, summary)
    expect(reportText).toContain("TPM Safety")
    expect(reportText).toContain("lowTpmMode ON")
    expect(reportText).toContain("Budget Guard")
    expect(reportText).toContain("[EXCEEDED!]")
  })

  // FUNCTION 3: Headless / Unix-Pipes (unit + real Bun.spawn CLI E2E)
  test("3. Unix-Pipes & Headless: 256KB stdin truncation, clean JSON/stdout, --read-only, and real CLI Bun.spawn exit codes 0/1/2", async () => {
    // 1) Stdin > 256 KB truncation without crashing
    const huge = "A".repeat(MAX_HEADLESS_STDIN_BYTES + 10_000)
    const bounded = await readBoundedStdin(Readable.from([huge]), MAX_HEADLESS_STDIN_BYTES)
    expect(bounded.truncated).toBe(true)
    expect(Buffer.byteLength(bounded.text, "utf8")).toBe(MAX_HEADLESS_STDIN_BYTES)

    // 2) runHeadlessPipe with --read-only & ANSI stripping
    let outBuf = ""
    let errBuf = ""
    let seenPrompt = ""
    const unitRes = await runHeadlessPipe(
      {
        prompt: "check diff",
        stdinText: "diff --git a/a.ts b/a.ts",
        stdinTruncated: true,
        readOnly: true,
        json: true,
        model: "groq/llama-3.3-70b",
        executePrompt: async (req) => {
          seenPrompt = req.prompt
          return {
            model: req.model ?? "groq/llama-3.3-70b",
            response: "\x1b[32mNo issues found\x1b[0m",
            usage: { inputTokens: 100, outputTokens: 20 },
          }
        },
      },
      {
        stdout: (c) => { outBuf += c },
        stderr: (c) => { errBuf += c },
      },
    )
    expect(unitRes.exitCode).toBe(0)
    expect(errBuf).toContain("truncated")
    expect(seenPrompt).toContain("<piped_input>")
    expect(seenPrompt).toContain("Read-only mode")
    expect(outBuf).toBe(stripAnsi(outBuf)) // 0 ANSI codes in stdout
    const parsedUnit = JSON.parse(outBuf)
    expect(parsedUnit.ok).toBe(true)
    expect(parsedUnit.response).toBe("No issues found")

    // 3) Real CLI process via Bun.spawn with piped stdin
    const repoRoot = path.resolve(import.meta.dir, "../../../..")
    const cliEntry = path.resolve(repoRoot, "packages/cli/src/index.ts")
    const preloadCandidates = [
      path.resolve(repoRoot, "packages/tui/node_modules/@opentui/solid/scripts/preload.js"),
      path.resolve(repoRoot, "node_modules/@opentui/solid/scripts/preload.js"),
    ]
    const solidPreload = preloadCandidates.find((p) => fs.existsSync(p))
    const spawnCli = (args: string[]) =>
      solidPreload ? ["bun", "--preload", solidPreload, cliEntry, ...args] : ["bun", cliEntry, ...args]

    // 3a, 3b, 3c) Run real CLI processes concurrently to stay fast
    const procOk = Bun.spawn(spawnCli(["-p", "review this", "--json", "--no-tools"]), {
      stdin: new Response("const x = 1;\n"),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, MITSUCODE_HEADLESS_MOCK: "OK: {{prompt}}" },
    })
    const procErr = Bun.spawn(spawnCli(["-p", "fail me", "--json"]), {
      stdin: new Response(""),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, MITSUCODE_HEADLESS_MOCK: "ERROR:Provider 429 rate limit" },
    })
    const procBad = Bun.spawn(spawnCli(["--json"]), {
      stdin: new Response(""),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, MITSUCODE_HEADLESS_MOCK: "ignored" },
    })

    const [stdoutOk, exitOk, stdoutErr, exitErr, exitBad] = await Promise.all([
      new Response(procOk.stdout).text(),
      procOk.exited,
      new Response(procErr.stdout).text(),
      procErr.exited,
      procBad.exited,
    ])

    expect(exitOk).toBe(0)
    expect(stdoutOk).toBe(stripAnsi(stdoutOk))
    const jsonOk = JSON.parse(stdoutOk.trim())
    expect(jsonOk.ok).toBe(true)
    expect(jsonOk.response).toContain("<piped_input>")
    expect(jsonOk.response).toContain("const x = 1;")
    expect(jsonOk.response).toContain("Tools are disabled")

    expect(exitErr).toBe(1)
    const jsonErr = JSON.parse(stdoutErr.trim())
    expect(jsonErr.ok).toBe(false)
    expect(jsonErr.error).toContain("429")

    expect(exitBad).toBe(2)
  }, 15_000)

  // REGRESSION: Token budget in Vibe-Build + lowTpmMode (< 4500)
  test("4. Token budget regression: Stage 3 adds 0 overhead to Vibe-Build & lowTpmMode (< 4500 tokens)", () => {
    const coreTools: ToolDefinition[] = ["read", "edit", "write", "glob", "grep", "shell", "todowrite", "question"].map(
      (name) => ({
        type: "tool",
        name,
        description: `Execute ${name}`,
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
    const totalTokens = compacted.estimatedTokens + Math.ceil("привет".length / 4)
    expect(totalTokens).toBeLessThan(4_500)
  })
})
