import { RGBA } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import {
  computeBackdropFrame,
  getBackdropConfig,
  subscribeBackdropConfig,
  subscribeKatanaEvents,
  type BackdropConfig,
  type BackdropMode,
  type BackdropView,
} from "@mitsucode/core/mitsu/backdrop"
import { useTerminalDimensions } from "../util/terminal-dimensions"

const rgbaCache = new Map<string, RGBA>()

function cachedRgba(hex: string): RGBA {
  let color = rgbaCache.get(hex)
  if (!color) {
    color = RGBA.fromHex(hex)
    rgbaCache.set(hex, color)
  }
  return color
}

const INTRO_DURATION_MS = 450
const INTRO_STEP_MS = 90 // ~11 FPS strictly during 450ms Iaijutsu unsheathe intro
const GLINT_INTERVAL_MS = 7_500
const GLINT_DURATION_MS = 1_200
const GLINT_STEP_MS = 100 // 10 FPS strictly during 1.2s 3D blade glint pass
const PULSE_DURATION_MS = 600
const PULSE_STEP_MS = 100 // 10 FPS strictly during 600ms tsuba alert pulse
const PARTICLE_STEP_MS = 400 // 2.5 FPS gentle drift in outer margins

export function MitsuBackdrop(props: {
  view: BackdropView
  mode: BackdropMode
  streaming?: boolean
  skipIntro?: boolean
  configDir?: string
}) {
  const dimensions = useTerminalDimensions()
  const [config, setConfig] = createSignal<BackdropConfig>(getBackdropConfig(props.configDir))
  const [glintProgress, setGlintProgress] = createSignal<number | undefined>(undefined)
  const [introProgress, setIntroProgress] = createSignal<number | undefined>(undefined)
  const [tsubaPulse, setTsubaPulse] = createSignal<number>(0)
  const [particlePhase, setParticlePhase] = createSignal<number>(0)

  let introDone = Boolean(props.skipIntro)
  let cancelIntroTimer: (() => void) | undefined

  const cancelIntro = () => {
    if (introDone && introProgress() === undefined) return
    introDone = true
    cancelIntroTimer?.()
    cancelIntroTimer = undefined
    setIntroProgress(undefined)
  }

  // Instantly cancel the 450ms Iaijutsu intro on any keypress without consuming input
  useKeyboard(() => {
    if (introProgress() !== undefined) {
      cancelIntro()
    }
  })

  createEffect(() => {
    const dir = props.configDir
    setConfig(getBackdropConfig(dir))
    const unsub = subscribeBackdropConfig((next) => setConfig(next))
    onCleanup(unsub)
  })

  const isVisible = createMemo(() => {
    const cfg = config()
    if (cfg.theme === "none") return false
    if (props.view === "session" && cfg.persist === "home-only") return false
    return true
  })

  // One-shot 450ms Iaijutsu unsheathe intro on empty home startup
  createEffect(() => {
    if (introDone) return
    const cfg = config()
    if (!isVisible() || props.view !== "home" || !cfg.intro || cfg.animation !== "animated") {
      cancelIntro()
      return
    }
    const totalSteps = Math.max(1, Math.round(INTRO_DURATION_MS / INTRO_STEP_MS))
    let step = 0
    setIntroProgress(0)
    const timer = setInterval(() => {
      step++
      if (step >= totalSteps) {
        cancelIntro()
        return
      }
      setIntroProgress(step / totalSteps)
    }, INTRO_STEP_MS)
    cancelIntroTimer = () => clearInterval(timer)
    onCleanup(() => {
      clearInterval(timer)
    })
  })

  // Cancel intro immediately if user navigates into an active session
  createEffect(() => {
    if (props.view === "session" && introProgress() !== undefined) {
      cancelIntro()
    }
  })

  // Economical animation scheduler:
  // - 3D blade glint every 7.5s (10 FPS for 1.2s, 0 FPS idle)
  // - Event hooks: "glint" (/sprint, /verify) and "alert" (HIGH/CRITICAL finding tsuba pulse)
  // - Gentle outer-margin particle drift (2.5 FPS)
  // - Automatically pauses during LLM streaming and stops completely in static mode
  createEffect(() => {
    const active = isVisible() && config().animation === "animated" && !props.streaming
    if (!active) {
      setGlintProgress(undefined)
      setTsubaPulse(0)
      return
    }

    let sweepTimer: ReturnType<typeof setInterval> | undefined
    let pulseTimer: ReturnType<typeof setInterval> | undefined

    const stopSweep = () => {
      if (sweepTimer !== undefined) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      setGlintProgress(undefined)
    }

    const startSweep = () => {
      if (introProgress() !== undefined) return
      stopSweep()
      const totalSteps = Math.max(1, Math.round(GLINT_DURATION_MS / GLINT_STEP_MS))
      let step = 0
      setGlintProgress(0)
      sweepTimer = setInterval(() => {
        step++
        if (step > totalSteps) {
          stopSweep()
          return
        }
        setGlintProgress(step / totalSteps)
      }, GLINT_STEP_MS)
    }

    const stopPulse = () => {
      if (pulseTimer !== undefined) {
        clearInterval(pulseTimer)
        pulseTimer = undefined
      }
      setTsubaPulse(0)
    }

    const startPulse = () => {
      stopPulse()
      const totalSteps = Math.max(1, Math.round(PULSE_DURATION_MS / PULSE_STEP_MS))
      let step = 0
      setTsubaPulse(1)
      pulseTimer = setInterval(() => {
        step++
        if (step >= totalSteps) {
          stopPulse()
          return
        }
        setTsubaPulse(Math.max(0, 1 - step / totalSteps))
      }, PULSE_STEP_MS)
    }

    const cycleTimer = setInterval(startSweep, GLINT_INTERVAL_MS)
    const particleTimer = setInterval(() => {
      if (introProgress() !== undefined) return
      setParticlePhase((prev) => (prev + 0.015) % 1)
    }, PARTICLE_STEP_MS)

    const unsubEvents = subscribeKatanaEvents((kind) => {
      if (kind === "glint") startSweep()
      else if (kind === "alert") startPulse()
    })

    onCleanup(() => {
      clearInterval(cycleTimer)
      clearInterval(particleTimer)
      unsubEvents()
      stopSweep()
      stopPulse()
    })
  })

  // Geometry is strictly locked to root terminal dimensions (rootCols x rootRows).
  // Dynamic dimming (Home 100% vs Session sessionDim%) and themes adjust RGB without shifting layout.
  const frame = createMemo(() => {
    if (!isVisible()) return null
    const dims = dimensions()
    const cfg = config()
    return computeBackdropFrame({
      width: dims.width,
      height: dims.height,
      view: props.view,
      mode: props.mode,
      config: { ...cfg, persist: "always" },
      glintProgress: glintProgress(),
      introProgress: introProgress(),
      tsubaPulse: tsubaPulse(),
      particlePhase: cfg.animation === "animated" ? particlePhase() : 0,
      showParticles: cfg.animation === "animated",
    })
  })

  return (
    <Show when={frame()} keyed={false}>
      {(activeFrame) => (
        <Show when={activeFrame().visible}>
          <box
            id="mitsu-backdrop"
            position="absolute"
            top={0}
            left={0}
            width={activeFrame().width}
            height={activeFrame().height}
            zIndex={0}
            overflow="hidden"
          >
            <For each={activeFrame().rows}>
              {(row) => (
                <box
                  position="absolute"
                  top={row.y}
                  left={row.x}
                  width={row.width}
                  height={1}
                  overflow="hidden"
                >
                  <text wrapMode="none" selectable={false}>
                    <For each={row.spans}>
                      {(span) => <span style={{ fg: cachedRgba(span.color) }}>{span.text}</span>}
                    </For>
                  </text>
                </box>
              )}
            </For>
          </box>
        </Show>
      )}
    </Show>
  )
}
