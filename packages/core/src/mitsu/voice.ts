import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveMitsuConfigDir, resolveBinaryPath, terminateProcessTree } from "./platform.js"
import { getActiveLanguage } from "./i18n.js"

export type VoiceBackend = "auto" | "local" | "groq" | "openai"
export type ResolvedVoiceBackend = "local" | "groq" | "openai" | "none"

export interface VoiceConfig {
  readonly backend: VoiceBackend
  readonly autosend: boolean
  readonly lang: string // "auto" | "ru" | "en" | ...
  readonly configVersion?: number
}

export interface VoiceRecorderSpec {
  readonly tool: string
  readonly binary: string
  readonly args: (outWavPath: string) => string[]
  readonly platform: NodeJS.Platform
}

export interface VoiceTranscriptionResult {
  readonly ok: boolean
  readonly text: string
  readonly rawText?: string
  readonly backend: ResolvedVoiceBackend
  readonly durationMs: number
  readonly silence?: boolean
  readonly error?: string
}

export const MAX_VOICE_RECORD_SECONDS = 120
export const MIN_VOICE_RECORD_MS = 300
export const MIN_VALID_WAV_BYTES = 1000
export const VOICE_HOTKEY = "alt+v"
export const VOICE_CONFIG_VERSION = 2

const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  backend: "auto",
  autosend: true,
  lang: "auto",
  configVersion: VOICE_CONFIG_VERSION,
}

const WHISPER_HALLUCINATION_PATTERNS: readonly RegExp[] = [
  /^\[blank_audio\]$/i,
  /^\(blank audio\)$/i,
  /^\[silence\]$/i,
  /^\(silence\)$/i,
  /^\[(?:music|музыка|аплодисменты|applause)\]$/i,
  /^\((?:music|музыка)\)$/i,
  /^thank you\.?!*$/i,
  /^thanks for watching\.?!*$/i,
  /^спасибо за просмотр[.!?\s]*$/i,
  /^субтитры(?:\s|:|$).*$/i,
  /^продолжение следует[.!?\s]*$/i,
  /^подписывайтесь(?:\s|$).*$/i,
  /^you\.?!*$/i,
]

let cachedRecorder: { readonly key: string; readonly spec: VoiceRecorderSpec | null } | null = null

export function clearVoiceRecorderCache(): void {
  cachedRecorder = null
}

export function resolveVoiceConfigPath(overrideConfigDir?: string): string {
  return path.join(overrideConfigDir ?? resolveMitsuConfigDir(), "voice.json")
}

export function resolveVoiceTempDir(): string {
  const dir = path.join(os.tmpdir(), "mitsucode-voice")
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

export function loadVoiceConfig(overrideConfigDir?: string): VoiceConfig {
  const file = resolveVoiceConfigPath(overrideConfigDir)
  try {
    if (!fs.existsSync(file)) return { ...DEFAULT_VOICE_CONFIG }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<VoiceConfig>
    const backend: VoiceBackend =
      parsed.backend === "local" || parsed.backend === "groq" || parsed.backend === "openai" ? parsed.backend : "auto"
    // Migrate legacy v1 default (`autosend: false` without configVersion >= 2) to `autosend: true`
    const isV2 = typeof parsed.configVersion === "number" && parsed.configVersion >= VOICE_CONFIG_VERSION
    const autosend = isV2 ? Boolean(parsed.autosend) : true
    return {
      backend,
      autosend,
      lang: typeof parsed.lang === "string" && parsed.lang.trim() ? parsed.lang.trim().toLowerCase() : "auto",
      configVersion: VOICE_CONFIG_VERSION,
    }
  } catch {
    return { ...DEFAULT_VOICE_CONFIG }
  }
}

export function saveVoiceConfig(patch: Partial<VoiceConfig>, overrideConfigDir?: string): VoiceConfig {
  const next: VoiceConfig = {
    ...loadVoiceConfig(overrideConfigDir),
    ...patch,
    configVersion: VOICE_CONFIG_VERSION,
  }
  const file = resolveVoiceConfigPath(overrideConfigDir)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", "utf8")
  return next
}

export function detectVoiceRecorder(
  platform: NodeJS.Platform = process.platform,
  whichFn?: (bin: string) => string | null | undefined,
): VoiceRecorderSpec | null {
  const useCache = whichFn === undefined && platform === process.platform
  if (useCache && cachedRecorder && cachedRecorder.key === platform) {
    return cachedRecorder.spec
  }
  const lookup = whichFn ?? resolveBinaryPath
  let spec: VoiceRecorderSpec | null = null

  if (platform === "linux") {
    // Priority: parecord / pw-record (PulseAudio / PipeWire — never locks raw ALSA hardware) -> arecord -D default -> rec -> ffmpeg
    const parecord = lookup("parecord")
    if (parecord) {
      spec = {
        tool: "parecord",
        binary: parecord,
        args: (out) => ["--format=s16le", "--rate=16000", "--channels=1", "--file-format=wav", "--latency-msec=20", out],
        platform,
      }
    } else {
      const pw = lookup("pw-record")
      if (pw) {
        spec = {
          tool: "pw-record",
          binary: pw,
          args: (out) => ["--format=s16", "--rate=16000", "--channels=1", out],
          platform,
        }
      } else {
        const arecord = lookup("arecord")
        if (arecord) {
          spec = {
            tool: "arecord",
            binary: arecord,
            args: (out) => [
              "-D",
              "default",
              "-f",
              "S16_LE",
              "-r",
              "16000",
              "-c",
              "1",
              "-t",
              "wav",
              "-d",
              String(MAX_VOICE_RECORD_SECONDS),
              out,
            ],
            platform,
          }
        } else {
          const rec = lookup("rec")
          if (rec) {
            spec = {
              tool: "rec",
              binary: rec,
              args: (out) => ["-q", "-r", "16000", "-c", "1", "-b", "16", out, "trim", "0", String(MAX_VOICE_RECORD_SECONDS)],
              platform,
            }
          } else {
            const ffmpeg = lookup("ffmpeg")
            if (ffmpeg) {
              spec = {
                tool: "ffmpeg",
                binary: ffmpeg,
                args: (out) => ["-y", "-f", "pulse", "-i", "default", "-ar", "16000", "-ac", "1", "-t", String(MAX_VOICE_RECORD_SECONDS), out],
                platform,
              }
            }
          }
        }
      }
    }
  } else if (platform === "darwin") {
    const rec = lookup("rec")
    if (rec) {
      spec = {
        tool: "rec",
        binary: rec,
        args: (out) => ["-q", "-r", "16000", "-c", "1", "-b", "16", out, "trim", "0", String(MAX_VOICE_RECORD_SECONDS)],
        platform,
      }
    } else {
      const ffmpeg = lookup("ffmpeg")
      if (ffmpeg) {
        spec = {
          tool: "ffmpeg",
          binary: ffmpeg,
          args: (out) => ["-y", "-f", "avfoundation", "-i", ":0", "-ar", "16000", "-ac", "1", "-t", String(MAX_VOICE_RECORD_SECONDS), out],
          platform,
        }
      }
    }
  } else if (platform === "win32") {
    const ffmpeg = lookup("ffmpeg")
    if (ffmpeg) {
      spec = {
        tool: "ffmpeg",
        binary: ffmpeg,
        args: (out) => ["-y", "-f", "dshow", "-i", "audio=default", "-ar", "16000", "-ac", "1", "-t", String(MAX_VOICE_RECORD_SECONDS), out],
        platform,
      }
    } else {
      const ps = lookup("powershell") ?? lookup("pwsh")
      if (ps) {
        spec = {
          tool: "powershell-winmm",
          binary: ps,
          args: (out) => {
            const escaped = out.replace(/'/g, "''")
            const script = [
              "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class Mci { [DllImport(\"winmm.dll\")] public static extern int mciSendString(string cmd, System.Text.StringBuilder ret, int len, IntPtr cb); }'",
              "[Mci]::mciSendString('open new type waveaudio alias mitsu', $null, 0, [IntPtr]::Zero) | Out-Null",
              "[Mci]::mciSendString('set mitsu bitspersample 16 channels 1 samplespersec 16000', $null, 0, [IntPtr]::Zero) | Out-Null",
              "[Mci]::mciSendString('record mitsu', $null, 0, [IntPtr]::Zero) | Out-Null",
              `try { Start-Sleep -Seconds ${MAX_VOICE_RECORD_SECONDS} } finally { [Mci]::mciSendString('save mitsu "${escaped}"', $null, 0, [IntPtr]::Zero) | Out-Null; [Mci]::mciSendString('close mitsu', $null, 0, [IntPtr]::Zero) | Out-Null }`,
            ].join("; ")
            return ["-NoProfile", "-Command", script]
          },
          platform,
        }
      }
    }
  }

  if (useCache) {
    cachedRecorder = { key: platform, spec }
  }
  return spec
}

export function getRecorderInstallHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === "darwin") return "Install SoX or FFmpeg: `brew install sox` (or `brew install ffmpeg`)."
  if (platform === "win32") return "Install FFmpeg (`winget install Gyan.FFmpeg`) or ensure PowerShell is available."
  return "Install PulseAudio/PipeWire/ALSA recorder: `sudo apt install pulseaudio-utils` (or `pipewire-audio-client-libraries` / `alsa-utils`)."
}

/**
 * Fixes streaming WAV headers where `parecord`/`pw-record`/`arecord` leave `0xFFFFFFFF` or `0`
 * in RIFF or `data` chunk sizes after SIGINT, which causes cloud STT APIs to reject the file.
 */
export function repairWavHeaderIfNeeded(filePath: string): boolean {
  const buf = fs.readFileSync(filePath)
  if (buf.length < 44) return false
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return false

  let changed = false
  const expectedRiffSize = buf.length - 8
  const currentRiffSize = buf.readUInt32LE(4)
  if (currentRiffSize === 0xffffffff || currentRiffSize === 0 || currentRiffSize !== expectedRiffSize) {
    buf.writeUInt32LE(expectedRiffSize, 4)
    changed = true
  }

  // Locate the `data` subchunk dynamically (handles extended headers with LIST/INFO/fact chunks)
  let off = 12
  while (off + 8 <= buf.length) {
    const chunkId = buf.toString("ascii", off, off + 4)
    const chunkSize = buf.readUInt32LE(off + 4)
    if (chunkId === "data") {
      const expectedDataSize = buf.length - (off + 8)
      if (chunkSize === 0xffffffff || chunkSize === 0 || chunkSize !== expectedDataSize) {
        buf.writeUInt32LE(expectedDataSize, off + 4)
        changed = true
      }
      break
    }
    if (chunkSize === 0xffffffff || off + 8 + chunkSize > buf.length) break
    off += 8 + chunkSize + (chunkSize % 2)
  }

  if (changed) {
    fs.writeFileSync(filePath, buf)
  }
  return changed
}

export function detectLocalWhisper(
  whichFn: (bin: string) => string | null | undefined = resolveBinaryPath,
  env: NodeJS.ProcessEnv = process.env,
  configDir: string = resolveMitsuConfigDir(),
): { readonly binary: string | null; readonly modelPath: string | null } {
  const binary =
    whichFn("whisper-cli") ?? whichFn("whisper.cpp") ?? whichFn("faster-whisper") ?? whichFn("whisper") ?? null

  let modelPath: string | null = null
  const envModel = env.WHISPER_MODEL_PATH?.trim()
  if (envModel && fs.existsSync(envModel)) {
    modelPath = path.resolve(envModel)
  } else {
    const dir = path.join(configDir, "whisper")
    try {
      if (fs.existsSync(dir)) {
        const candidates = fs.readdirSync(dir).filter((f) => f.endsWith(".bin") || f.endsWith(".gguf"))
        // Prefer fast base/small/tiny models if present
        const fast = candidates.find((f) => /base|small|tiny/i.test(f)) ?? candidates[0]
        if (fast) modelPath = path.join(dir, fast)
      }
    } catch {
      // ignore
    }
  }
  return { binary, modelPath }
}

export function resolveEffectiveSttBackend(options?: {
  readonly preferred?: VoiceBackend
  readonly env?: NodeJS.ProcessEnv
  readonly whichFn?: (bin: string) => string | null | undefined
  readonly configDir?: string
}): { readonly backend: ResolvedVoiceBackend; readonly reason: string; readonly localBinary?: string; readonly localModel?: string } {
  const env = options?.env ?? process.env
  const whichFn = options?.whichFn ?? resolveBinaryPath
  const configDir = options?.configDir ?? resolveMitsuConfigDir()
  const preferred = options?.preferred ?? loadVoiceConfig(configDir).backend

  const local = detectLocalWhisper(whichFn, env, configDir)
  const hasLocal = Boolean(local.binary && local.modelPath)
  const hasGroq = Boolean(env.GROQ_API_KEY?.trim())
  const hasOpenAi = Boolean(env.OPENAI_API_KEY?.trim())

  if (preferred === "local") {
    return hasLocal
      ? { backend: "local", reason: `local (${path.basename(local.binary!)})`, localBinary: local.binary!, localModel: local.modelPath! }
      : { backend: "none", reason: "Local whisper binary or WHISPER_MODEL_PATH not found." }
  }
  if (preferred === "groq") {
    return hasGroq
      ? { backend: "groq", reason: "Groq whisper-large-v3-turbo" }
      : { backend: "none", reason: "GROQ_API_KEY is not configured. Run `/connect` or export GROQ_API_KEY." }
  }
  if (preferred === "openai") {
    return hasOpenAi
      ? { backend: "openai", reason: "OpenAI gpt-4o-mini-transcribe" }
      : { backend: "none", reason: "OPENAI_API_KEY is not configured. Run `/connect` or export OPENAI_API_KEY." }
  }

  // Speed-first auto priority: groq (~0.3-0.7s) -> openai -> local whisper.cpp
  if (hasGroq) {
    return { backend: "groq", reason: "auto -> Groq whisper-large-v3-turbo" }
  }
  if (hasOpenAi) {
    return { backend: "openai", reason: "auto -> OpenAI gpt-4o-mini-transcribe" }
  }
  if (hasLocal) {
    return { backend: "local", reason: `auto -> local (${path.basename(local.binary!)})`, localBinary: local.binary!, localModel: local.modelPath! }
  }
  return {
    backend: "none",
    reason: "No STT backend ready. Set GROQ_API_KEY (fast free Whisper), OPENAI_API_KEY, or install whisper-cli + WHISPER_MODEL_PATH.",
  }
}

export function cleanWhisperTranscript(raw: string): string {
  const cleaned = raw
    .replace(/\[BLANK_AUDIO\]/gi, "")
    .replace(/\(blank audio\)/gi, "")
    .replace(/\[SILENCE\]/gi, "")
    .replace(/\(silence\)/gi, "")
    .replace(/\[(?:music|музыка|аплодисменты|applause)\]/gi, "")
    .replace(/\s+/g, " ")
    .trim()

  if (!cleaned) return ""
  for (const pat of WHISPER_HALLUCINATION_PATTERNS) {
    if (pat.test(cleaned)) return ""
  }
  // Reject punctuation-only or < 2 meaningful characters
  const meaningful = cleaned.replace(/[\p{P}\p{S}\s]+/gu, "")
  if (meaningful.length < 2) return ""
  return cleaned
}

export function mergeVoiceTranscript(existingText: string, transcript: string): string {
  const left = existingText.trim()
  const right = transcript.trim()
  if (!left) return right
  if (!right) return left
  return `${left} ${right}`
}

export function safeUnlinkTempAudio(filePath: string | undefined | null): void {
  if (!filePath) return
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  } catch {
    // ignore cleanup failures
  }
}

export async function transcribeAudioFile(
  audioPath: string,
  options?: {
    readonly backend?: VoiceBackend
    readonly lang?: string
    readonly env?: NodeJS.ProcessEnv
    readonly whichFn?: (bin: string) => string | null | undefined
    readonly configDir?: string
    readonly fetchImpl?: typeof fetch
    readonly groqEndpoint?: string
    readonly openaiEndpoint?: string
    readonly deleteAfter?: boolean
  },
): Promise<VoiceTranscriptionResult> {
  const started = Date.now()
  const resolvedPath = path.resolve(audioPath)
  if (!fs.existsSync(resolvedPath)) {
    return { ok: false, text: "", backend: "none", durationMs: 0, error: `Audio file not found: ${resolvedPath}` }
  }

  const env = options?.env ?? process.env
  const cfg = loadVoiceConfig(options?.configDir)
  const resolvedBackend = resolveEffectiveSttBackend({
    preferred: options?.backend ?? cfg.backend,
    env,
    whichFn: options?.whichFn,
    configDir: options?.configDir,
  })

  const effectiveLang = (() => {
    const l = (options?.lang ?? cfg.lang ?? "auto").trim().toLowerCase()
    if (l && l !== "auto") return l
    const uiLang = getActiveLanguage()
    return uiLang && uiLang !== "auto" ? uiLang : ""
  })()

  try {
    if (resolvedBackend.backend === "none") {
      return { ok: false, text: "", backend: "none", durationMs: Date.now() - started, error: resolvedBackend.reason }
    }

    // Ensure WAV header is valid before sending to STT
    if (path.extname(resolvedPath).toLowerCase() === ".wav") {
      try {
        repairWavHeaderIfNeeded(resolvedPath)
      } catch {
        // non-fatal
      }
    }

    if (resolvedBackend.backend === "local") {
      const threads = Math.min(Math.max(1, os.cpus().length), 8)
      const args = ["-m", resolvedBackend.localModel!, "-f", resolvedPath, "-t", String(threads), "--no-timestamps"]
      if (effectiveLang) args.push("-l", effectiveLang)
      const res = spawnSync(resolvedBackend.localBinary!, args, { encoding: "utf8", timeout: 60_000, shell: false })
      if (res.status !== 0) {
        return {
          ok: false,
          text: "",
          backend: "local",
          durationMs: Date.now() - started,
          error: `Local whisper failed: ${(res.stderr || res.stdout).trim().slice(0, 220)}`,
        }
      }
      const rawText = (res.stdout || "").trim()
      const text = cleanWhisperTranscript(rawText)
      return {
        ok: true,
        text,
        rawText,
        silence: text.length === 0,
        backend: "local",
        durationMs: Date.now() - started,
      }
    }

    // Cloud multipart/form-data (Groq or OpenAI)
    const isGroq = resolvedBackend.backend === "groq"
    const endpoint = isGroq
      ? (options?.groqEndpoint ?? "https://api.groq.com/openai/v1/audio/transcriptions")
      : (options?.openaiEndpoint ?? "https://api.openai.com/openai/v1/audio/transcriptions")
    const apiKey = isGroq ? env.GROQ_API_KEY?.trim() : env.OPENAI_API_KEY?.trim()
    const model = isGroq ? "whisper-large-v3-turbo" : "gpt-4o-mini-transcribe"

    const fileBytes = fs.readFileSync(resolvedPath)
    const ext = path.extname(resolvedPath).toLowerCase()
    const mime =
      ext === ".mp3" ? "audio/mpeg" : ext === ".m4a" ? "audio/mp4" : ext === ".ogg" ? "audio/ogg" : "audio/wav"

    const form = new FormData()
    form.append("file", new Blob([fileBytes], { type: mime }), path.basename(resolvedPath))
    form.append("model", model)
    form.append("response_format", "json")
    form.append("temperature", "0")
    if (effectiveLang) form.append("language", effectiveLang)

    const fetchFn = options?.fetchImpl ?? globalThis.fetch
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(30_000),
    })

    if (!res.ok) {
      const errBody = await res.text().catch(() => "")
      return {
        ok: false,
        text: "",
        backend: resolvedBackend.backend,
        durationMs: Date.now() - started,
        error: `${resolvedBackend.backend.toUpperCase()} STT HTTP ${res.status}: ${errBody.slice(0, 200)}`,
      }
    }

    const data = (await res.json()) as { text?: string }
    const rawText = typeof data.text === "string" ? data.text : ""
    const text = cleanWhisperTranscript(rawText)
    return {
      ok: true,
      text,
      rawText,
      silence: text.length === 0,
      backend: resolvedBackend.backend,
      durationMs: Date.now() - started,
    }
  } catch (err) {
    return {
      ok: false,
      text: "",
      backend: resolvedBackend.backend,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    if (options?.deleteAfter) safeUnlinkTempAudio(resolvedPath)
  }
}

export class VoiceRecorderController {
  private child: ChildProcess | null = null
  private tool: string | null = null
  private outPath: string | null = null
  private startedAt = 0
  private maxTimer: ReturnType<typeof setTimeout> | null = null
  private recording = false
  private stopping = false
  private stderrChunks: string[] = []

  isRecording(): boolean {
    return this.recording
  }

  getElapsedSeconds(): number {
    if (!this.recording || this.startedAt === 0) return 0
    return Math.floor((Date.now() - this.startedAt) / 1000)
  }

  start(options?: {
    readonly onAutoStop?: () => void
    readonly onUnexpectedExit?: (reason: string) => void
  }): { readonly ok: boolean; readonly message: string; readonly tool?: string; readonly startMs?: number } {
    const t0 = performance.now()
    if (this.recording) return { ok: true, message: "Already recording.", tool: this.tool ?? undefined }
    const spec = detectVoiceRecorder()
    if (!spec) {
      return { ok: false, message: `No microphone recorder found. ${getRecorderInstallHint()}` }
    }
    const dir = resolveVoiceTempDir()
    const outPath = path.join(dir, `mitsu-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.wav`)
    this.stderrChunks = []

    const child = spawn(spec.binary, spec.args(outPath), {
      stdio: [spec.tool === "ffmpeg" ? "pipe" : "ignore", "ignore", "pipe"],
      detached: false,
    })

    child.stderr?.on("data", (chunk: Buffer) => {
      if (this.stderrChunks.length < 16) this.stderrChunks.push(chunk.toString("utf8"))
    })

    this.child = child
    this.tool = spec.tool
    this.outPath = outPath
    this.startedAt = Date.now()
    this.recording = true
    this.stopping = false

    child.once("exit", (code, signal) => {
      if (!this.stopping && this.recording) {
        // Recorder crashed prematurely before user stopped it
        this.cleanupTimer()
        this.recording = false
        this.child = null
        const errText = this.stderrChunks.join("").trim().split(/\r?\n/)[0] || `exited with code ${code ?? signal}`
        safeUnlinkTempAudio(this.outPath)
        this.outPath = null
        options?.onUnexpectedExit?.(`${spec.tool} failed: ${errText.slice(0, 140)}`)
      }
    })

    child.once("error", (err) => {
      if (!this.stopping && this.recording) {
        this.cleanupTimer()
        this.recording = false
        this.child = null
        safeUnlinkTempAudio(this.outPath)
        this.outPath = null
        options?.onUnexpectedExit?.(`${spec.tool} spawn error: ${err.message}`)
      }
    })

    this.maxTimer = setTimeout(() => {
      if (this.recording && options?.onAutoStop) options.onAutoStop()
    }, MAX_VOICE_RECORD_SECONDS * 1000)

    return {
      ok: true,
      message: `Recording via ${spec.tool}...`,
      tool: spec.tool,
      startMs: Math.round(performance.now() - t0),
    }
  }

  async stop(): Promise<{
    readonly ok: boolean
    readonly filePath?: string
    readonly durationMs: number
    readonly stopMs?: number
    readonly error?: string
  }> {
    if (!this.recording) return { ok: false, durationMs: 0, error: "Not recording." }
    const stopStart = performance.now()
    const durationMs = Date.now() - this.startedAt
    const filePath = this.outPath
    const child = this.child
    const tool = this.tool
    this.stopping = true
    this.cleanupTimer()
    this.recording = false
    this.child = null
    this.outPath = null
    this.tool = null

    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(termTimer)
          resolve()
        }
        child.once("exit", finish)
        child.once("close", finish)

        // Graceful stop: 'q' for ffmpeg, SIGINT on POSIX, SIGTERM fallback after 1500ms (NEVER SIGKILL first!)
        try {
          if (tool === "ffmpeg" && child.stdin && !child.stdin.destroyed) {
            child.stdin.write("q\n")
            child.stdin.end()
          }
          if (process.platform !== "win32") {
            child.kill("SIGINT")
          } else {
            child.kill("SIGTERM")
          }
        } catch {
          // ignore if already exited
        }

        const termTimer = setTimeout(() => {
          try {
            if (child.exitCode === null && child.signalCode === null) {
              if (process.platform !== "win32") child.kill("SIGTERM")
              else if (child.pid) terminateProcessTree(child.pid)
            }
          } catch {
            // ignore
          }
          setTimeout(finish, 250)
        }, 1500)
      })
    }

    const stopMs = Math.round(performance.now() - stopStart)

    if (durationMs < MIN_VOICE_RECORD_MS) {
      safeUnlinkTempAudio(filePath)
      return { ok: false, durationMs, stopMs, error: `Recording too short (${durationMs}ms < ${MIN_VOICE_RECORD_MS}ms); ignored.` }
    }
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, durationMs, stopMs, error: "Recorded audio file is missing." }
    }
    const size = fs.statSync(filePath).size
    if (size <= MIN_VALID_WAV_BYTES) {
      safeUnlinkTempAudio(filePath)
      return {
        ok: false,
        durationMs,
        stopMs,
        error: `Recorded audio too small (${size}B <= ${MIN_VALID_WAV_BYTES}B). Check microphone input.`,
      }
    }

    // Repair streaming WAV headers (0xFFFFFFFF -> exact byte length) so Groq/OpenAI always accept it
    try {
      repairWavHeaderIfNeeded(filePath)
    } catch {
      // non-fatal
    }

    return { ok: true, filePath, durationMs, stopMs }
  }

  cancel(): void {
    this.stopping = true
    this.cleanupTimer()
    const child = this.child
    const filePath = this.outPath
    this.recording = false
    this.child = null
    this.outPath = null
    this.tool = null
    if (child?.pid && child.exitCode === null) {
      try {
        if (process.platform !== "win32") child.kill("SIGINT")
        else terminateProcessTree(child.pid)
      } catch {
        // ignore
      }
    }
    safeUnlinkTempAudio(filePath)
  }

  private cleanupTimer(): void {
    if (this.maxTimer) {
      clearTimeout(this.maxTimer)
      this.maxTimer = null
    }
  }
}

let activeVoiceController: VoiceRecorderController | null = null
let voiceExitHookInstalled = false

export function getVoiceRecorderController(): VoiceRecorderController {
  if (!activeVoiceController) activeVoiceController = new VoiceRecorderController()
  if (!voiceExitHookInstalled) {
    voiceExitHookInstalled = true
    const cleanup = () => {
      try {
        activeVoiceController?.cancel()
      } catch {
        // ignore cleanup errors on exit
      }
    }
    process.once("exit", cleanup)
    process.once("SIGINT", cleanup)
    process.once("SIGTERM", cleanup)
  }
  return activeVoiceController
}

export function formatVoiceStatus(overrideConfigDir?: string): string {
  const cfg = loadVoiceConfig(overrideConfigDir)
  const rec = detectVoiceRecorder()
  const stt = resolveEffectiveSttBackend({ preferred: cfg.backend, configDir: overrideConfigDir })
  return [
    `MitsuCode /voice Status (hotkey: ${VOICE_HOTKEY})`,
    `  Recorder  : ${rec ? `${rec.tool} (${rec.binary})` : `MISSING — ${getRecorderInstallHint()}`}`,
    `  STT Engine: ${stt.backend === "none" ? `NOT READY (${stt.reason})` : `${stt.backend} (${stt.reason})`}`,
    `  Config    : backend=${cfg.backend} · autosend=${cfg.autosend ? "on" : "off"} · lang=${cfg.lang}`,
  ].join("\n")
}
