import { RGBA } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { getGuardMode, subscribeGuardMode, type GuardMode } from "@mitsucode/core/mitsu/guardrails"
import { getScopeConfig, subscribeScopeConfig, type ScopeMode } from "@mitsucode/core/mitsu/scope"
import { formatContextBar, getContextZone } from "@mitsucode/core/mitsu/context-radar"
import { useTerminalDimensions } from "../util/terminal-dimensions"
import { useTheme } from "../context/theme"
import { useLocation } from "../context/location"
import { useData } from "../context/data"

export function TopStatusBar(props: { percent: number; paddingHorizontal?: number }) {
  const dimensions = useTerminalDimensions()
  const theme = useTheme()
  const location = useLocation()
  const data = useData()

  const workspaceDir = createMemo(
    () => location.ref?.directory ?? data.location.default()?.directory ?? process.cwd(),
  )

  const [guardMode, setGuardModeSignal] = createSignal<GuardMode>(getGuardMode(workspaceDir()))
  const [scopeMode, setScopeModeSignal] = createSignal<ScopeMode>(getScopeConfig(workspaceDir()).mode)

  createEffect(() => {
    const dir = workspaceDir()
    const refresh = () => {
      setGuardModeSignal(getGuardMode(dir))
      setScopeModeSignal(getScopeConfig(dir).mode)
    }
    refresh()
    const unsubGuard = subscribeGuardMode(refresh)
    const unsubScope = subscribeScopeConfig(refresh)
    onCleanup(() => {
      unsubGuard()
      unsubScope()
    })
  })

  const scopeDotColor = createMemo(() => {
    const mode = scopeMode()
    if (mode === "CUSTOM") return RGBA.fromHex("#38bdf8")
    if (mode === "UNLOCKED") return RGBA.fromHex("#ef4444")
    return RGBA.fromHex("#22c55e")
  })

  const guardColor = createMemo(() => {
    const mode = guardMode()
    if (mode === "STRICT") return RGBA.fromHex("#ef4444")
    if (mode === "OFF") return RGBA.fromHex("#eab308")
    return RGBA.fromHex("#22c55e")
  })

  const clamped = createMemo(() =>
    Number.isFinite(props.percent) ? Math.max(0, Math.round(props.percent)) : 0,
  )
  const zone = createMemo(() => getContextZone(clamped()))
  const ctxColor = createMemo(() => {
    const z = zone()
    if (z === "CRITICAL") return RGBA.fromHex("#ef4444")
    if (z === "WARN") return RGBA.fromHex("#eab308")
    return RGBA.fromHex("#38bdf8")
  })
  const bar = createMemo(() => formatContextBar(clamped(), 10))
  const pad = () => props.paddingHorizontal ?? 2

  return (
    <Show when={dimensions().height >= 14 && dimensions().width >= 50}>
      <box
        width="100%"
        flexDirection="row"
        justifyContent="flex-end"
        backgroundColor={theme.background.base}
        paddingTop={1}
        paddingLeft={pad()}
        paddingRight={pad()}
        gap={2}
        flexShrink={0}
      >
        <text fg={theme.text.muted} wrapMode="none">
          <span style={{ fg: scopeDotColor() }}>● </span>
          SCOPE: <span style={{ fg: theme.text.base }}>{scopeMode()}</span>
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          GUARD: <span style={{ fg: guardColor() }}>{guardMode()}</span>
        </text>
        <text fg={theme.text.muted} wrapMode="none">
          CTX <span style={{ fg: ctxColor() }}>{clamped()}%</span>{" "}
          <span style={{ fg: ctxColor() }}>{bar()}</span>
        </text>
      </box>
    </Show>
  )
}
