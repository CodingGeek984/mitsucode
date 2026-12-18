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

  const frame = createMemo(() =>
    computeBackdropFrame({
      width: dimensions().width,
      height: dimensions().height,
      view: props.view,
      mode: props.mode,
      config: config(),
    }),
  )

  return (
    <Show when={frame().visible}>
      <box
        id="mitsu-backdrop"
        position="absolute"
        top={0}
        left={0}
        width={frame().width}
        height={frame().height}
        zIndex={0}
        overflow="hidden"
      >
        <For each={frame().rows}>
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
  )
}
