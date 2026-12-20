import { RGBA, TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import {
  computeCheckpointFileDiff,
  deleteCheckpoint,
  loadCheckpoints,
  restoreCheckpoint,
  subscribeCheckpoints,
  type CheckpointRecord,
} from "@mitsucode/core/mitsu/checkpoints"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { useData } from "../context/data"
import { useToast } from "../ui/toast"
import { useTerminalDimensions } from "../util/terminal-dimensions"

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16)
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function TimeTravelOverlay() {
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()
  const location = useLocation()
  const data = useData()
  const toast = useToast()
  const dimensions = useTerminalDimensions()

  const workspaceDir = createMemo(
    () => location.ref?.directory ?? data.location.default()?.directory ?? process.cwd(),
  )

  const [records, setRecords] = createSignal<CheckpointRecord[]>(loadCheckpoints(workspaceDir()))
  const [selectedIndex, setSelectedIndex] = createSignal(0)
  const [confirming, setConfirming] = createSignal(false)

  const refresh = () => {
    setRecords(loadCheckpoints(workspaceDir()))
  }

  createEffect(() => {
    workspaceDir()
    refresh()
    const unsub = subscribeCheckpoints(refresh)
    onCleanup(unsub)
  })

  const selected = createMemo(() => {
    const list = records()
    if (list.length === 0) return undefined
    const idx = Math.max(0, Math.min(selectedIndex(), list.length - 1))
    return list[idx]
  })

  createEffect(() => {
    const len = records().length
    if (len === 0) setSelectedIndex(0)
    else if (selectedIndex() >= len) setSelectedIndex(len - 1)
  })

  const previewDiff = createMemo(() => {
    const item = selected()
    if (!item || item.files.length === 0) return []
    const first = item.files[0]!
    return computeCheckpointFileDiff(workspaceDir(), item.id, first, 12)
  })

  const move = (delta: number) => {
    if (confirming()) return
    const len = records().length
    if (len === 0) return
    setSelectedIndex((prev) => (prev + delta + len) % len)
  }

  const executeRollback = () => {
    const item = selected()
    if (!item) return
    setConfirming(false)
    try {
      const result = restoreCheckpoint(workspaceDir(), item.id)
      refresh()
      toast.show({
        variant: "success",
        title: "Time-Travel Rollback Complete",
        message: `Restored ${result.restoredFiles.length} file(s), removed ${result.deletedFiles.length} created file(s). Backup: ${result.backup.id}`,
        duration: 7000,
      })
    } catch (error) {
      toast.show({
        variant: "error",
        title: "Rollback failed",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const deleteSelected = () => {
    if (confirming()) return
    const item = selected()
    if (!item) return
    deleteCheckpoint(workspaceDir(), item.id)
    refresh()
    toast.show({ variant: "info", message: `Deleted checkpoint ${item.id}` })
  }

  Keymap.createLayer(() => ({
    priority: 100,
    commands: [
      { bind: "down,j", title: "Next checkpoint", group: "Time-Travel", run: () => move(1) },
      { bind: "up,k", title: "Previous checkpoint", group: "Time-Travel", run: () => move(-1) },
      {
        bind: "return,r",
        title: "Rollback checkpoint",
        group: "Time-Travel",
        run: () => {
          if (!selected()) return
          if (confirming()) executeRollback()
          else setConfirming(true)
        },
      },
      {
        bind: "y",
        title: "Confirm rollback",
        group: "Time-Travel",
        run: () => {
          if (confirming()) executeRollback()
        },
      },
      {
        bind: "n",
        title: "Cancel rollback",
        group: "Time-Travel",
        run: () => {
          if (confirming()) setConfirming(false)
        },
      },
      { bind: "d", title: "Delete checkpoint", group: "Time-Travel", run: deleteSelected },
      {
        bind: "escape",
        title: "Close",
        group: "Time-Travel",
        run: () => {
          if (confirming()) {
            setConfirming(false)
            return
          }
          dialog.clear()
        },
      },
    ],
  }))

  const wide = createMemo(() => dimensions().width >= 96)
  const listHeight = createMemo(() => Math.max(6, Math.min(16, dimensions().height - 14)))
  const pageRows = createMemo(() => (wide() ? listHeight() : Math.max(4, Math.floor(listHeight() / 2))))
  const scrollOffset = createMemo(() => {
    const total = records().length
    const page = pageRows()
    if (total <= page) return 0
    const idx = selectedIndex()
    return Math.max(0, Math.min(idx - Math.floor(page / 2), total - page))
  })
  const visibleRecords = createMemo(() => records().slice(scrollOffset(), scrollOffset() + pageRows()))

  return (
    <box
      flexDirection="column"
      width="100%"
      backgroundColor={RGBA.fromHex("#0b0b0c")}
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      gap={1}
    >
      {/* Header */}
      <box flexDirection="row" justifyContent="space-between" width="100%" flexShrink={0}>
        <box flexDirection="row" gap={2}>
          <text fg={RGBA.fromHex("#ffffff")} attributes={TextAttributes.BOLD} wrapMode="none">
            TIME-TRAVEL CHECKPOINTS
          </text>
          <text fg={RGBA.fromHex("#71717a")} wrapMode="none">
            {records().length > 0 ? `${selectedIndex() + 1}/${records().length} · ` : ""}max 25
          </text>
        </box>
        <Show when={confirming()}>
          <text fg={RGBA.fromHex("#eab308")} attributes={TextAttributes.BOLD} wrapMode="none">
            Confirm rollback? [y/N]
          </text>
        </Show>
      </box>

      {/* Body */}
      <Show
        when={records().length > 0}
        fallback={
          <box paddingTop={2} paddingBottom={2}>
            <text fg={RGBA.fromHex("#71717a")}>
              No checkpoints recorded yet. File edits create checkpoints automatically, or run /checkpoint.
            </text>
          </box>
        }
      >
        <box flexDirection={wide() ? "row" : "column"} gap={2} width="100%" height={listHeight()}>
          {/* List */}
          <box
            flexDirection="column"
            width={wide() ? "48%" : "100%"}
            height={wide() ? "100%" : Math.max(4, Math.floor(listHeight() / 2))}
            border={["right"]}
            borderColor={RGBA.fromHex("#27272a")}
            paddingRight={wide() ? 1 : 0}
          >
            <For each={visibleRecords()}>
              {(item, index) => {
                const absIndex = () => scrollOffset() + index()
                const isSelected = () => absIndex() === selectedIndex()
                const modeColor = () =>
                  item.mode === "Sec-Audit" ? RGBA.fromHex("#ef4444") : RGBA.fromHex("#38bdf8")
                return (
                  <box
                    flexDirection="row"
                    gap={1}
                    width="100%"
                    backgroundColor={isSelected() ? RGBA.fromHex("#18181b") : undefined}
                    paddingLeft={1}
                    paddingRight={1}
                    onMouseUp={() => {
                      setConfirming(false)
                      setSelectedIndex(absIndex())
                    }}
                  >
                    <text fg={RGBA.fromHex("#71717a")} flexShrink={0} wrapMode="none">
                      {formatTime(item.timestamp)}
                    </text>
                    <text fg={modeColor()} flexShrink={0} wrapMode="none">
                      {item.mode}
                    </text>
                    <text
                      fg={isSelected() ? RGBA.fromHex("#ffffff") : theme.text.base}
                      flexGrow={1}
                      flexShrink={1}
                      minWidth={0}
                      wrapMode="none"
                      truncate
                    >
                      {item.promptSummary}
                    </text>
                    <text fg={RGBA.fromHex("#71717a")} flexShrink={0} wrapMode="none">
                      {item.files.length}f
                    </text>
                  </box>
                )
              }}
            </For>
          </box>

          {/* Preview */}
          <Show when={selected()}>
            {(item) => (
              <box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0} gap={1}>
                <text fg={RGBA.fromHex("#ffffff")} attributes={TextAttributes.BOLD} wrapMode="none" truncate>
                  {item().promptSummary}
                </text>
                <text fg={RGBA.fromHex("#71717a")} wrapMode="none">
                  ID: {item().id} · {formatTime(item().timestamp)} · {item().files.length} file(s)
                </text>
                <box flexDirection="column">
                  <For each={item().files.slice(0, 5)}>
                    {(file) => (
                      <text wrapMode="none" truncate fg={theme.text.base}>
                        <span
                          style={{
                            fg: file.existedBefore ? RGBA.fromHex("#38bdf8") : RGBA.fromHex("#22c55e"),
                            attributes: TextAttributes.BOLD,
                          }}
                        >
                          {file.existedBefore ? "MODIFIED" : "CREATED "}
                        </span>{" "}
                        {file.path}
                      </text>
                    )}
                  </For>
                  <Show when={item().files.length > 5}>
                    <text fg={RGBA.fromHex("#71717a")}>+{item().files.length - 5} more file(s)</text>
                  </Show>
                </box>
                <Show when={previewDiff().length > 0}>
                  <box
                    flexDirection="column"
                    backgroundColor={RGBA.fromHex("#161618")}
                    paddingLeft={1}
                    paddingRight={1}
                    border={["left"]}
                    borderColor={RGBA.fromHex("#38bdf8")}
                  >
                    <For each={previewDiff().slice(0, 8)}>
                      {(line) => (
                        <text
                          wrapMode="none"
                          truncate
                          fg={
                            line.startsWith("+")
                              ? RGBA.fromHex("#22c55e")
                              : line.startsWith("-")
                                ? RGBA.fromHex("#ef4444")
                                : RGBA.fromHex("#a1a1aa")
                          }
                        >
                          {line}
                        </text>
                      )}
                    </For>
                  </box>
                </Show>
              </box>
            )}
          </Show>
        </box>
      </Show>

      {/* Footer hotkeys */}
      <box
        flexDirection="row"
        flexWrap="wrap"
        columnGap={2}
        border={["top"]}
        borderColor={RGBA.fromHex("#27272a")}
        paddingTop={1}
        flexShrink={0}
      >
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          ↑/↓ j/k <span style={{ fg: RGBA.fromHex("#71717a") }}>navigate</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          enter/r <span style={{ fg: RGBA.fromHex("#71717a") }}>rollback</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          d <span style={{ fg: RGBA.fromHex("#71717a") }}>delete</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          esc <span style={{ fg: RGBA.fromHex("#71717a") }}>close</span>
        </text>
      </box>
    </box>
  )
}
