import { RGBA, TextAttributes, type BoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "../../util/terminal-dimensions"
import { createMemo, createSignal, For, Show } from "solid-js"
import { useTheme } from "../../context/theme"
import { Locale } from "../../util/locale"
import { stringWidth } from "../../util/string-width"

export type PromptModeOption = {
  readonly id: string
  readonly name: string
  readonly color: RGBA
}

export function PromptMetadataRow(props: {
  mode: "normal" | "shell"
  agent?: string
  agents?: readonly PromptModeOption[]
  activeAgentID?: string
  onSelectAgent?: (id: string) => void
  autoAudit?: boolean
  autoAuditScanning?: boolean
  onToggleAutoAudit?: () => void
  language?: string
  auto: boolean
  model: string
  provider: string
  variant?: string
  /** What the workspace's limits leave for the model, once it is running low. */
  limit?: { readonly text: string; readonly danger: boolean }
  muted: boolean
  highlight: RGBA
  agentAlpha: number
  modelAlpha: number
  variantAlpha: number
}) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  // The row's own width once laid out: beside the session tabs the prompt is narrower than the terminal.
  const [measured, setMeasured] = createSignal<number>()
  const showModeStrip = createMemo(
    () => props.mode === "normal" && (props.agents?.length ?? 0) > 1 && dimensions().width >= 52,
  )
  const showAutoAudit = createMemo(
    () => props.mode === "normal" && props.autoAudit !== undefined && dimensions().width >= 60,
  )
  const showLanguage = createMemo(
    () => props.mode === "normal" && Boolean(props.language) && dimensions().width >= 76,
  )
  const modeLabelWidth = createMemo(() => {
    if (!showModeStrip() || !props.agents) return props.agent ?? ""
    return props.agents.map((item) => item.name).join("  ")
  })
  const reservedRight = createMemo(() => {
    let width = 0
    if (showLanguage() && props.language) {
      width += stringWidth(`  Lang: ${props.language}`)
    }
    if (showAutoAudit()) {
      width += props.autoAuditScanning
        ? stringWidth("  Auto-Audit: SCANNING...")
        : stringWidth(props.autoAudit ? "  Auto-Audit: ON" : "  Auto-Audit: OFF")
    }
    return width
  })
  const layout = createMemo(() => {
    if (props.mode === "shell") return { agent: props.agent ?? "Shell", model: "" }
    const baseWidth = measured() ?? Math.max(0, dimensions().width - (dimensions().width < 44 ? 9 : 13))
    return promptMetadataLayout({
      width: Math.max(0, baseWidth - reservedRight()),
      terminalWidth: dimensions().width,
      agent: modeLabelWidth(),
      auto: props.auto,
      model: props.model,
      provider: props.provider,
      variant: props.variant,
      limit: props.limit?.text,
    })
  })

  return (
    <box
      flexDirection="row"
      gap={1}
      flexGrow={1}
      flexShrink={1}
      minWidth={0}
      justifyContent="space-between"
      onSizeChange={function (this: BoxRenderable) {
        setMeasured(this.width)
      }}
    >
      <box flexDirection="row" gap={1} flexGrow={1} flexShrink={1} minWidth={0}>
        <Show
          when={(props.mode === "shell" || props.agent) && (layout().agent || layout().model)}
          fallback={<box height={1} />}
        >
          <Show
            when={showModeStrip() && props.agents}
            fallback={
              <Show when={layout().agent}>
                {(agent) => (
                  <text fg={fade(props.highlight, props.agentAlpha)} attributes={TextAttributes.BOLD}>
                    {agent()}
                  </text>
                )}
              </Show>
            }
          >
            {(agents) => (
              <box flexDirection="row" gap={1} flexShrink={0}>
                <For each={agents()}>
                  {(item) => {
                    const active = () => item.id === props.activeAgentID
                    return (
                      <text
                        flexShrink={0}
                        wrapMode="none"
                        fg={fade(active() ? item.color : theme.text.muted, props.agentAlpha)}
                        attributes={active() ? TextAttributes.BOLD : undefined}
                        onMouseUp={() => props.onSelectAgent?.(item.id)}
                      >
                        {item.name}
                      </text>
                    )
                  }}
                </For>
              </box>
            )}
          </Show>
          <Show when={props.mode === "normal" && layout().auto}>
            <text fg={fade(theme.text.muted, props.agentAlpha)}>auto</text>
          </Show>
          <Show when={props.mode === "normal" && layout().model}>
            <box flexDirection="row" gap={1} flexGrow={1} flexShrink={1} minWidth={0}>
              <Show when={layout().agent || showModeStrip()}>
                <text fg={fade(theme.text.muted, props.modelAlpha)}>·</text>
              </Show>
              <text
                flexShrink={1}
                minWidth={0}
                wrapMode="none"
                truncate
                fg={fade(props.muted ? theme.text.muted : theme.text.base, props.modelAlpha)}
              >
                {layout().model}
              </text>
              <Show when={layout().provider}>
                {(provider) => (
                  <text flexShrink={0} fg={fade(theme.text.muted, props.modelAlpha)}>
                    {provider()}
                  </text>
                )}
              </Show>
              <Show when={layout().variant}>
                {(variant) => (
                  <>
                    <text flexShrink={0} fg={fade(theme.text.muted, props.variantAlpha)}>
                      ·
                    </text>
                    <text
                      flexShrink={0}
                      fg={fade(theme.text.feedback.warning.base, props.variantAlpha)}
                      attributes={TextAttributes.BOLD}
                    >
                      {variant()}
                    </text>
                  </>
                )}
              </Show>
              <Show when={layout().limit ? props.limit : undefined}>
                {(limit) => (
                  <text
                    flexShrink={0}
                    marginLeft={1}
                    wrapMode="none"
                    fg={fade(limit().danger ? theme.text.feedback.error.base : theme.text.muted, props.modelAlpha)}
                  >
                    {limit().text}
                  </text>
                )}
              </Show>
            </box>
          </Show>
        </Show>
      </box>
      <Show when={showLanguage() || showAutoAudit()}>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={showLanguage() && props.language}>
            {(lang) => (
              <box flexShrink={0}>
                <text wrapMode="none" fg={fade(theme.text.muted, props.modelAlpha)}>
                  Lang:{" "}
                  <span style={{ fg: fade(RGBA.fromHex("#94a3b8"), props.modelAlpha) }}>
                    {lang()}
                  </span>
                </text>
              </box>
            )}
          </Show>
          <Show when={showAutoAudit()}>
            <box flexShrink={0} onMouseUp={() => props.onToggleAutoAudit?.()}>
              <text wrapMode="none" fg={fade(theme.text.muted, props.modelAlpha)}>
                Auto-Audit:{" "}
                <span
                  style={{
                    fg: fade(
                      props.autoAuditScanning || props.autoAudit ? RGBA.fromHex("#38bdf8") : theme.text.muted,
                      props.modelAlpha,
                    ),
                    attributes: props.autoAuditScanning ? TextAttributes.BOLD : undefined,
                  }}
                >
                  {props.autoAuditScanning ? "SCANNING..." : props.autoAudit ? "ON" : "OFF"}
                </span>
              </text>
            </box>
          </Show>
        </box>
      </Show>
    </box>
  )
}

function fade(color: RGBA, alpha: number) {
  return RGBA.fromValues(color.r, color.g, color.b, color.a * alpha)
}

type Layout = {
  agent?: string
  auto?: boolean
  model: string
  provider?: string
  variant?: string
  limit?: string
}

function promptMetadataLayout(input: {
  width: number
  terminalWidth: number
  agent: string
  auto?: boolean
  model: string
  provider: string
  variant?: string
  limit?: string
}) {
  const agent = input.terminalWidth < 44 ? undefined : input.agent
  const provider = input.terminalWidth < 44 ? "" : input.provider
  const limit = input.limit
  const selection = { variant: input.variant, limit }
  const candidates: Layout[] = [
    { agent, auto: input.auto, model: input.model, provider, ...selection },
    { agent, model: input.model, provider, ...selection },
    { agent, model: input.model, ...selection },
  ]
  const fit = candidates.find((candidate) => stringWidth(text(candidate)) <= input.width)
  if (fit) return fit

  const prefix = agent ? `${agent} · ` : ""
  const suffix = `${input.variant ? ` · ${input.variant}` : ""}${limit ? `  ${limit}` : ""}`
  return {
    agent,
    model: Locale.truncateWidth(
      input.model,
      Math.max(9, input.width - stringWidth(prefix) - stringWidth(suffix)),
    ).replace(/\s+…$/, "…"),
    ...selection,
  }
}

function text(input: Layout) {
  return [
    ...(input.agent ? [input.agent] : []),
    ...(input.auto ? ["auto"] : []),
    ...(input.model ? [...(input.agent ? ["·"] : []), input.model] : []),
    ...(input.provider ? [input.provider] : []),
    ...(input.variant ? ["·", input.variant] : []),
    ...(input.limit ? [` ${input.limit}`] : []),
  ].join(" ")
}
