import { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import {
  computeBackdropFrame,
  getBackdropConfig,
  subscribeBackdropConfig,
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

const GLINT_INTERVAL_MS = 7_000
const GLINT_DURATION_MS = 1_200
const GLINT_STEP_MS = 100 // 10 FPS strictly during the 1.2s glint pass (0 FPS while idle)

export function MitsuBackdrop(props: {
  view: BackdropView
  mode: BackdropMode
  streaming?: boolean
  configDir?: string
}) {
  const dimensions = useTerminalDimensions()
  const [config, setConfig] = createSignal<BackdropConfig>(getBackdropConfig(props.configDir))
  const [glintProgress, setGlintProgress] = createSignal<number | undefined>(undefined)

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

  // Ultra-lightweight blade glint scheduler:
  // - Runs a 1.2s sweep at 10 FPS once every 7s
  // - 0 timers / 0 redraws during idle periods or when static
  // - Automatically pauses while LLM is actively streaming
  createEffect(() => {
    const active = isVisible() && config().animation === "animated" && !props.streaming
    if (!active) {
      setGlintProgress(undefined)
      return
    }

    let sweepTimer: ReturnType<typeof setInterval> | undefined
    const stopSweep = () => {
      if (sweepTimer !== undefined) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      setGlintProgress(undefined)
    }

    const startSweep = () => {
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

    const cycleTimer = setInterval(startSweep, GLINT_INTERVAL_MS)
    onCleanup(() => {
      clearInterval(cycleTimer)
      stopSweep()
    })
  })

  // Geometry is strictly locked to root terminal dimensions (rootCols x rootRows).
  // Dynamic dimming (Home 100% vs Session sessionDim%) and reactive accent only adjust RGB colors.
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
