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

export function MitsuBackdrop(props: {
  view: BackdropView
  mode: BackdropMode
  configDir?: string
}) {
  const dimensions = useTerminalDimensions()
  const [config, setConfig] = createSignal<BackdropConfig>(getBackdropConfig(props.configDir))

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

  // Locked strictly to root terminal dimensions (rootCols x rootRows) and intensity.
  // Switching Home <-> Session, changing mode, opening sidebars, or streaming text never recomputes rows.
  const frame = createMemo(() => {
    if (!isVisible()) return null
    const dims = dimensions()
    const cfg = config()
    return computeBackdropFrame({
      width: dims.width,
      height: dims.height,
      view: "home",
      mode: "Vibe-Build",
      config: { ...cfg, persist: "always" },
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
