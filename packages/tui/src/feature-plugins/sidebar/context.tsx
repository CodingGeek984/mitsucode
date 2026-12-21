import { Plugin } from "@mitsucode/plugin/tui"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { loadPinnedFiles, subscribePinnedFiles } from "@mitsucode/core/mitsu/context-pins"
import { contextUsage } from "../../util/session"

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
})

export function SidebarContext(props: { context: Plugin.Context; sessionID: string }) {
  const theme = props.context.theme
  const msg = createMemo(() => props.context.data.session.message.list(props.sessionID))
  const session = createMemo(() => props.context.data.session.get(props.sessionID))
  const cost = createMemo(() => props.context.data.session.cost(props.sessionID))
  const workspaceDir = createMemo(() => session()?.location?.directory ?? process.cwd())

  const [pinned, setPinned] = createSignal<string[]>(loadPinnedFiles(workspaceDir()))
  createEffect(() => {
    const dir = workspaceDir()
    setPinned(loadPinnedFiles(dir))
    const unsub = subscribePinnedFiles(() => setPinned(loadPinnedFiles(dir)))
    onCleanup(unsub)
  })

  const state = createMemo(() =>
    contextUsage(msg(), props.context.data.location.model.list(session()?.location), session()?.revert?.messageID),
  )

  return (
    <Show when={state() || cost() > 0 || pinned().length > 0}>
      <box>
        <text fg={theme.text.base}>
          <b>Context</b>
        </text>
        <Show when={state()}>
          {(value) => (
            <>
              <text fg={theme.text.muted}>{value().tokens.toLocaleString()} tokens</text>
              <Show when={value().percent !== undefined}>
                <text fg={theme.text.muted}>{value().percent}% used</text>
              </Show>
            </>
          )}
        </Show>
        <Show when={cost() > 0}>
          <text fg={theme.text.muted}>{money.format(cost())} spent</text>
        </Show>
        <Show when={pinned().length > 0}>
          <box paddingTop={1}>
            <text fg={theme.text.base}>
              <b>Pinned ({pinned().length})</b>
            </text>
            <For each={pinned().slice(0, 8)}>
              {(file) => (
                <text fg={theme.text.muted} wrapMode="none" truncate>
                  • {file}
                </text>
              )}
            </For>
          </box>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "opencode.sidebar.context",
  setup(context) {
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarContext context={context} sessionID={props.sessionID} />,
    })
  },
})
