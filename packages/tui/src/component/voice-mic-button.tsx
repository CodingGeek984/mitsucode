/** @jsxImportSource @opentui/solid */
import { RGBA, TextAttributes, type MouseEvent } from "@opentui/core"
import { createSignal, onCleanup } from "solid-js"
import { useToast } from "../ui/toast"
import { usePromptRef } from "../context/prompt"
import { Keymap } from "../context/keymap"
import type { PromptRef } from "./prompt"

export type VoiceUiPhase = "idle" | "recording" | "transcribing"

const [voicePhase, setVoicePhase] = createSignal<VoiceUiPhase>("idle")
const [voiceSeconds, setVoiceSeconds] = createSignal(0)
let timerHandle: ReturnType<typeof setInterval> | null = null

function clearVoiceTimer() {
  if (timerHandle) {
    clearInterval(timerHandle)
    timerHandle = null
  }
}

export function getVoiceUiPhase(): VoiceUiPhase {
  return voicePhase()
}

export function resetVoiceUiStateForTest(): void {
  clearVoiceTimer()
  setVoicePhase("idle")
  setVoiceSeconds(0)
}

export function formatVoiceTimer(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, "0")}`
}

export async function dispatchVoiceTranscriptToComposer(input: {
  readonly text: string
  readonly durationMs: number
  readonly autosend: boolean
  readonly composer?: PromptRef
  readonly toast?: { show: (opts: { variant: "info" | "success" | "warning" | "error"; title?: string; message: string; duration?: number }) => void }
}): Promise<boolean> {
  const { mergeVoiceTranscript } = await import("@mitsucode/core/mitsu/voice")
  const composer = input.composer
  if (!composer) {
    input.toast?.show({
      variant: "warning",
      title: "Voice transcribed",
      message: input.text.slice(0, 220),
      duration: 6000,
    })
    return false
  }
  const existing = composer.current
  const merged = mergeVoiceTranscript(existing?.text ?? "", input.text)
  composer.set({
    text: merged,
    files: existing?.files ?? [],
    agents: existing?.agents ?? [],
    pasted: existing?.pasted ?? [],
  })
  const secStr = (input.durationMs / 1000).toFixed(1)
  if (input.autosend) {
    composer.submit()
    input.toast?.show({
      variant: "success",
      title: `Voice sent (${secStr}s)`,
      message: input.text.slice(0, 180),
      duration: 4500,
    })
    return true
  }
  composer.focus()
  input.toast?.show({
    variant: "success",
    title: `Voice ready (${secStr}s)`,
    message: input.text.slice(0, 180),
    duration: 5000,
  })
  return false
}

export async function cancelVoiceRecording(
  toast?: { show: (opts: { variant: "info" | "success" | "warning" | "error"; title?: string; message: string; duration?: number }) => void },
): Promise<void> {
  if (voicePhase() !== "recording") return
  clearVoiceTimer()
  setVoicePhase("idle")
  setVoiceSeconds(0)
  const mod = await import("@mitsucode/core/mitsu/voice")
  mod.getVoiceRecorderController().cancel()
  toast?.show({
    variant: "warning",
    title: "Voice cancelled",
    message: "Recording discarded.",
    duration: 3000,
  })
}

export async function toggleVoiceRecording(options: {
  readonly getComposer: () => PromptRef | undefined
  readonly toast: { show: (opts: { variant: "info" | "success" | "warning" | "error"; title?: string; message: string; duration?: number }) => void }
}): Promise<void> {
  const mod = await import("@mitsucode/core/mitsu/voice")
  const ctrl = mod.getVoiceRecorderController()

  if (voicePhase() === "transcribing") {
    return
  }

  const stopAndSend = async () => {
    clearVoiceTimer()
    setVoicePhase("transcribing")
    const stopped = await ctrl.stop()
    if (!stopped.ok || !stopped.filePath) {
      setVoicePhase("idle")
      setVoiceSeconds(0)
      options.toast.show({
        variant: "warning",
        title: "Voice",
        message: stopped.error ?? "Recording failed.",
        duration: 5000,
      })
      return
    }
    const res = await mod.transcribeAudioFile(stopped.filePath, { deleteAfter: true })
    setVoicePhase("idle")
    setVoiceSeconds(0)
    if (!res.ok) {
      options.toast.show({
        variant: "error",
        title: "Voice STT error",
        message: res.error ?? "Transcription failed.",
        duration: 7000,
      })
      return
    }
    if (res.silence || !res.text) {
      options.toast.show({
        variant: "info",
        title: "Voice",
        message: "Тишина — сообщение не отправлено.",
        duration: 3500,
      })
      return
    }
    const cfg = mod.loadVoiceConfig()
    await dispatchVoiceTranscriptToComposer({
      text: res.text,
      durationMs: res.durationMs,
      autosend: cfg.autosend,
      composer: options.getComposer(),
      toast: options.toast,
    })
  }

  if (!ctrl.isRecording()) {
    const started = ctrl.start({
      onAutoStop: () => {
        void stopAndSend()
      },
      onUnexpectedExit: (reason) => {
        clearVoiceTimer()
        setVoicePhase("idle")
        setVoiceSeconds(0)
        options.toast.show({
          variant: "error",
          title: "Voice recorder stopped",
          message: reason,
          duration: 6000,
        })
      },
    })
    if (!started.ok) {
      setVoicePhase("idle")
      setVoiceSeconds(0)
      options.toast.show({
        variant: "error",
        title: "Voice unavailable",
        message: started.message,
        duration: 7000,
      })
      return
    }
    setVoiceSeconds(0)
    setVoicePhase("recording")
    clearVoiceTimer()
    timerHandle = setInterval(() => {
      if (ctrl.isRecording()) setVoiceSeconds(ctrl.getElapsedSeconds())
    }, 500)
    return
  }

  await stopAndSend()
}

export function VoiceMicButton(props: {
  readonly onToggle?: () => void
  readonly onCancel?: () => void
}) {
  const toast = useToast()
  const promptRef = (() => {
    try {
      return usePromptRef()
    } catch {
      return undefined
    }
  })()
  const [hovered, setHovered] = createSignal(false)

  // Esc cancels active recording cleanly without sending
  Keymap.createLayer(() => ({
    priority: 95,
    commands:
      voicePhase() === "recording"
        ? [
            {
              bind: "escape",
              title: "Cancel voice recording",
              group: "Voice",
              run: () => {
                if (props.onCancel) props.onCancel()
                else void cancelVoiceRecording(toast)
              },
            },
          ]
        : [],
  }))

  onCleanup(() => {
    // Keep global state intact across route switches (Home -> Session)
  })

  const handleClick = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    if (props.onToggle) {
      props.onToggle()
      return
    }
    void toggleVoiceRecording({
      getComposer: () => promptRef?.current,
      toast,
    })
  }

  const label = () => {
    const p = voicePhase()
    if (p === "recording") return ` ■ ${formatVoiceTimer(voiceSeconds())} `
    if (p === "transcribing") return " ◌ ... "
    return " 🎤 "
  }

  const fg = () => {
    const p = voicePhase()
    if (p === "recording") return RGBA.fromHex("#FFFFFF")
    if (p === "transcribing") return RGBA.fromHex("#F4F4F5")
    return hovered() ? RGBA.fromHex("#FFFFFF") : RGBA.fromHex("#F4F4F5")
  }

  const bg = () => {
    const p = voicePhase()
    if (p === "recording") return RGBA.fromHex("#E11D48")
    if (p === "transcribing") return RGBA.fromHex("#3F3F46")
    return hovered() ? RGBA.fromHex("#3F3F46") : RGBA.fromHex("#27272A")
  }

  return (
    <box
      id="prompt.input.voice"
      flexShrink={0}
      backgroundColor={bg()}
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseDown={handleClick}
    >
      <text
        fg={fg()}
        attributes={voicePhase() === "recording" ? TextAttributes.BOLD : undefined}
        wrapMode="none"
      >
        {label()}
      </text>
    </box>
  )
}
