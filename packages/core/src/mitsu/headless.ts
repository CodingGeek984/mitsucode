import { estimateTurnCostUsd } from "./cost.js"

export const MAX_HEADLESS_STDIN_BYTES = 256 * 1024

export interface HeadlessPipeOptions {
  readonly prompt?: string
  readonly stdinText?: string
  readonly stdinTruncated?: boolean
  readonly model?: string
  readonly agent?: string
  readonly json?: boolean
  readonly noTools?: boolean
  readonly readOnly?: boolean
  readonly quiet?: boolean
  readonly directory?: string
  readonly executePrompt: (req: HeadlessPromptRequest) => Promise<HeadlessPromptExecution>
}

export interface HeadlessPromptRequest {
  readonly prompt: string
  readonly model?: string
  readonly agent?: string
  readonly noTools: boolean
  readonly readOnly: boolean
  readonly directory: string
}

export interface HeadlessPromptExecution {
  readonly model: string
  readonly response: string
  readonly usage?: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cachedInputTokens?: number
    readonly reasoningTokens?: number
  }
}

export interface HeadlessJsonOutput {
  readonly ok: boolean
  readonly model?: string
  readonly response: string
  readonly usage?: {
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cachedInputTokens?: number
    readonly reasoningTokens?: number
  }
  readonly costUsd?: number | null
  readonly durationMs: number
  readonly error?: string
}

const ANSI_STRIP_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_STRIP_RE, "")
}

export async function readBoundedStdin(
  stream: NodeJS.ReadableStream = process.stdin,
  maxBytes: number = MAX_HEADLESS_STDIN_BYTES,
): Promise<{ readonly text: string; readonly truncated: boolean; readonly totalBytes: number }> {
  const chunks: Buffer[] = []
  let keptBytes = 0
  let totalBytes = 0
  let truncated = false

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8")
    totalBytes += buf.length
    if (keptBytes < maxBytes) {
      const remaining = maxBytes - keptBytes
      if (buf.length <= remaining) {
        chunks.push(buf)
        keptBytes += buf.length
      } else {
        chunks.push(buf.subarray(0, remaining))
        keptBytes += remaining
        truncated = true
      }
    } else {
      truncated = true
    }
  }

  return {
    text: Buffer.concat(chunks).toString("utf8"),
    truncated,
    totalBytes,
  }
}

export function buildHeadlessPrompt(prompt?: string, stdinText?: string, readOnly = false, noTools = false): string {
  const parts: string[] = []
  if (noTools) {
    parts.push("[HEADLESS_CONSTRAINT: Tools are disabled. Answer directly from the provided input without calling tools.]")
  } else if (readOnly) {
    parts.push("[HEADLESS_CONSTRAINT: Read-only mode. NEVER invoke write, edit, patch, delete, or mutating shell tools.]")
  }
  if (stdinText && stdinText.trim().length > 0) {
    parts.push(`<piped_input>\n${stdinText}\n</piped_input>`)
  }
  if (prompt && prompt.trim().length > 0) {
    parts.push(prompt.trim())
  }
  return parts.join("\n\n").trim()
}

export function installEpipeGuard(stream: NodeJS.WriteStream = process.stdout): () => void {
  const handler = (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE") {
      // Downstream pipe closed early (e.g. `| head -n 5`) — exit cleanly without stack trace
      process.exitCode = 0
      return
    }
    throw err
  }
  stream.on("error", handler)
  return () => stream.off("error", handler)
}

export async function runHeadlessPipe(
  options: HeadlessPipeOptions,
  io?: {
    readonly stdout?: (chunk: string) => void
    readonly stderr?: (chunk: string) => void
  },
): Promise<{ readonly exitCode: number; readonly output: HeadlessJsonOutput }> {
  const started = Date.now()
  const writeOut = io?.stdout ?? ((s: string) => { process.stdout.write(s) })
  const writeErr = io?.stderr ?? ((s: string) => { process.stderr.write(s) })

  if (options.stdinTruncated) {
    writeErr(`[mitsucode] Warning: piped stdin exceeded ${Math.round(MAX_HEADLESS_STDIN_BYTES / 1024)} KB and was truncated.\n`)
  }

  const finalPrompt = buildHeadlessPrompt(options.prompt, options.stdinText, Boolean(options.readOnly), Boolean(options.noTools))
  if (!finalPrompt) {
    const errMsg = "Headless mode requires a prompt (-p \"...\") or piped stdin input."
    const out: HeadlessJsonOutput = {
      ok: false,
      response: "",
      durationMs: Date.now() - started,
      error: errMsg,
    }
    if (options.json) writeOut(JSON.stringify(out) + "\n")
    else writeErr(`Error: ${errMsg}\n`)
    return { exitCode: 2, output: out }
  }

  try {
    const exec = await options.executePrompt({
      prompt: finalPrompt,
      model: options.model,
      agent: options.agent,
      noTools: Boolean(options.noTools),
      readOnly: Boolean(options.readOnly),
      directory: options.directory ?? process.cwd(),
    })

    const cleanResponse = stripAnsi(exec.response)
    const costUsd = exec.usage
      ? estimateTurnCostUsd({
          modelId: exec.model,
          inputTokens: exec.usage.inputTokens,
          outputTokens: exec.usage.outputTokens,
          cachedInputTokens: exec.usage.cachedInputTokens,
          reasoningTokens: exec.usage.reasoningTokens,
        }).costUsd
      : null

    const out: HeadlessJsonOutput = {
      ok: true,
      model: exec.model,
      response: cleanResponse,
      usage: exec.usage,
      costUsd,
      durationMs: Date.now() - started,
    }

    if (options.json) {
      writeOut(JSON.stringify(out) + "\n")
    } else {
      writeOut(cleanResponse.endsWith("\n") ? cleanResponse : `${cleanResponse}\n`)
    }
    return { exitCode: 0, output: out }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    const out: HeadlessJsonOutput = {
      ok: false,
      model: options.model,
      response: "",
      durationMs: Date.now() - started,
      error: errMsg,
    }
    if (options.json) {
      writeOut(JSON.stringify(out) + "\n")
    } else {
      writeErr(`Error: ${errMsg}\n`)
    }
    return { exitCode: 1, output: out }
  }
}
