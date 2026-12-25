import { RGBA, TextAttributes } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import {
  buildHardeningPrompt,
  filterFindings,
  getOpenSummary,
  loadFindings,
  subscribeFindings,
  updateFindingStatus,
  type FindingsFilter,
} from "@mitsucode/core/mitsu/findings-store"
import { collectChangedFiles, collectWorkspaceFiles, runAutoAudit } from "@mitsucode/core/mitsu/auto-audit"
import type { Finding, FindingSeverity } from "@mitsucode/core/mitsu/scanner"
import { useTheme } from "../context/theme"
import { useDialog } from "../ui/dialog"
import { Keymap } from "../context/keymap"
import { useLocation } from "../context/location"
import { useData } from "../context/data"
import { usePromptRef } from "../context/prompt"
import { useToast } from "../ui/toast"
import { useTerminalDimensions } from "../util/terminal-dimensions"

const FILTERS: readonly FindingsFilter[] = ["OPEN", "CRIT+HIGH", "ALL"]

function severityColor(severity: FindingSeverity): RGBA {
  if (severity === "CRITICAL") return RGBA.fromHex("#ef4444")
  if (severity === "HIGH") return RGBA.fromHex("#f97316")
  if (severity === "MEDIUM") return RGBA.fromHex("#eab308")
  return RGBA.fromHex("#71717a")
}

function severityShort(severity: FindingSeverity): string {
  if (severity === "CRITICAL") return "CRIT"
  if (severity === "HIGH") return "HIGH"
  if (severity === "MEDIUM") return "MED "
  return "LOW "
}

function sourceBadge(source: Finding["source"]): string {
  if (source === "static") return "[LOCAL]"
  if (source === "deps") return "[DEPS]"
  if (source === "docker") return "[DOCKER]"
  if (source === "probe") return "[PROBE]"
  return "[AI]"
}

function sourceColor(source: Finding["source"]): RGBA {
  if (source === "static") return RGBA.fromHex("#38bdf8")
  if (source === "deps") return RGBA.fromHex("#f59e0b")
  if (source === "docker") return RGBA.fromHex("#22d3ee")
  if (source === "probe") return RGBA.fromHex("#f43f5e")
  return RGBA.fromHex("#a78bfa")
}

export function FindingsOverlay() {
  const theme = useTheme().surface("dialog")
  const dialog = useDialog()
  const location = useLocation()
  const data = useData()
  const promptRef = (() => {
    try {
      return usePromptRef()
    } catch {
      return undefined
    }
  })()
  const toast = useToast()
  const dimensions = useTerminalDimensions()

  const workspaceDir = createMemo(
    () => location.ref?.directory ?? data.location.default()?.directory ?? process.cwd(),
  )

  const [allFindings, setAllFindings] = createSignal<Finding[]>(loadFindings(workspaceDir()))
  const [filter, setFilter] = createSignal<FindingsFilter>("OPEN")
  const [selectedIndex, setSelectedIndex] = createSignal(0)
  const [scanning, setScanning] = createSignal(false)

  const refresh = () => {
    setAllFindings(loadFindings(workspaceDir()))
  }

  createEffect(() => {
    workspaceDir()
    refresh()
    const unsub = subscribeFindings(refresh)
    onCleanup(unsub)
  })

  const summary = createMemo(() => getOpenSummary(allFindings()))
  const visible = createMemo(() => filterFindings(allFindings(), filter()))
  const selected = createMemo(() => {
    const list = visible()
    if (list.length === 0) return undefined
    const idx = Math.max(0, Math.min(selectedIndex(), list.length - 1))
    return list[idx]
  })

  createEffect(() => {
    const len = visible().length
    if (len === 0) setSelectedIndex(0)
    else if (selectedIndex() >= len) setSelectedIndex(len - 1)
  })

  const move = (delta: number) => {
    const len = visible().length
    if (len === 0) return
    setSelectedIndex((prev) => (prev + delta + len) % len)
  }

  const cycleFilter = () => {
    setFilter((prev) => {
      const idx = FILTERS.indexOf(prev)
      return FILTERS[(idx + 1) % FILTERS.length]!
    })
    setSelectedIndex(0)
  }

  const hardenSelected = () => {
    const item = selected()
    if (!item) return
    const promptText = buildHardeningPrompt(item)
    dialog.clear()
    queueMicrotask(() => {
      const composer = promptRef?.current
      if (!composer) {
        toast.show({
          variant: "warning",
          title: "No active prompt",
          message: "Open a session or home prompt to run hardening.",
        })
        return
      }
      composer.set({ text: promptText, files: [], agents: [], pasted: [] })
      composer.submit()
    })
  }

  const toggleIgnore = () => {
    const item = selected()
    if (!item) return
    const next = item.status === "IGNORED" ? "OPEN" : "IGNORED"
    updateFindingStatus(workspaceDir(), item.id, next)
    toast.show({
      variant: "info",
      message: next === "IGNORED" ? `Ignored ${item.ruleId}` : `Reopened ${item.ruleId}`,
    })
  }

  const markFixed = () => {
    const item = selected()
    if (!item) return
    updateFindingStatus(workspaceDir(), item.id, "FIXED")
    toast.show({ variant: "success", message: `Marked ${item.ruleId} as FIXED` })
  }

  const rescan = () => {
    if (scanning()) return
    setScanning(true)
    const dir = workspaceDir()
    const changed = collectChangedFiles(dir)
    const files = changed.length > 0 ? changed : collectWorkspaceFiles(dir)
    void runAutoAudit(dir, { files })
      .then((report) => {
        refresh()
        toast.show({
          variant: report.summary.total === 0 ? "success" : "warning",
          message: report.message,
        })
      })
      .catch((error) => {
        toast.show({
          variant: "error",
          title: "Scan failed",
          message: error instanceof Error ? error.message : String(error),
        })
      })
      .finally(() => setScanning(false))
  }

  Keymap.createLayer(() => ({
    priority: 100,
    commands: [
      { bind: "down,j", title: "Next finding", group: "Findings", run: () => move(1) },
      { bind: "up,k", title: "Previous finding", group: "Findings", run: () => move(-1) },
      { bind: "return,h", title: "Harden (Fix with AI)", group: "Findings", run: hardenSelected },
      { bind: "i", title: "Ignore / Reopen", group: "Findings", run: toggleIgnore },
      { bind: "m", title: "Mark Fixed", group: "Findings", run: markFixed },
      { bind: "r", title: "Re-scan", group: "Findings", run: rescan },
      { bind: "tab", title: "Switch filter", group: "Findings", run: cycleFilter },
      { bind: "escape", title: "Close", group: "Findings", run: () => dialog.clear() },
    ],
  }))

  const wide = createMemo(() => dimensions().width >= 96)
  const listHeight = createMemo(() => Math.max(6, Math.min(16, dimensions().height - 14)))
  const pageRows = createMemo(() => (wide() ? listHeight() : Math.max(4, Math.floor(listHeight() / 2))))
  const scrollOffset = createMemo(() => {
    const total = visible().length
    const page = pageRows()
    if (total <= page) return 0
    const idx = selectedIndex()
    return Math.max(0, Math.min(idx - Math.floor(page / 2), total - page))
  })
  const visibleSlice = createMemo(() => visible().slice(scrollOffset(), scrollOffset() + pageRows()))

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
        <box flexDirection="row" gap={2} flexShrink={1}>
          <text fg={RGBA.fromHex("#ffffff")} attributes={TextAttributes.BOLD} wrapMode="none">
            SECURITY FINDINGS
          </text>
          <text wrapMode="none" fg={RGBA.fromHex("#71717a")}>
            <span style={{ fg: RGBA.fromHex("#ef4444") }}>CRIT {summary().critical}</span>
            {"  "}
            <span style={{ fg: RGBA.fromHex("#f97316") }}>HIGH {summary().high}</span>
            {"  "}
            <span style={{ fg: RGBA.fromHex("#eab308") }}>MED {summary().medium}</span>
            {"  "}
            <span style={{ fg: RGBA.fromHex("#71717a") }}>LOW {summary().low}</span>
          </text>
        </box>
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Show when={scanning()}>
            <text fg={RGBA.fromHex("#38bdf8")} wrapMode="none">
              SCANNING...
            </text>
          </Show>
          <Show when={visible().length > 0}>
            <text fg={RGBA.fromHex("#71717a")} wrapMode="none">
              {selectedIndex() + 1}/{visible().length}
            </text>
          </Show>
          <text fg={RGBA.fromHex("#71717a")} wrapMode="none">
            FILTER: <span style={{ fg: RGBA.fromHex("#38bdf8") }}>{filter()}</span>
          </text>
        </box>
      </box>

      {/* Body */}
      <Show
        when={visible().length > 0}
        fallback={
          <box paddingTop={2} paddingBottom={2}>
            <text fg={RGBA.fromHex("#71717a")}>
              No open security findings. Run /scan, /deps, or /probe (0 tokens) to scan workspace.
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
            <For each={visibleSlice()}>
              {(item, index) => {
                const absIndex = () => scrollOffset() + index()
                const isSelected = () => absIndex() === selectedIndex()
                return (
                  <box
                    flexDirection="row"
                    gap={1}
                    width="100%"
                    backgroundColor={isSelected() ? RGBA.fromHex("#18181b") : undefined}
                    paddingLeft={1}
                    paddingRight={1}
                    onMouseUp={() => setSelectedIndex(absIndex())}
                  >
                    <text fg={severityColor(item.severity)} attributes={TextAttributes.BOLD} flexShrink={0} wrapMode="none">
                      {severityShort(item.severity)}
                    </text>
                    <text
                      fg={sourceColor(item.source)}
                      flexShrink={0}
                      wrapMode="none"
                    >
                      {sourceBadge(item.source)}
                    </text>
                    <text
                      fg={isSelected() ? RGBA.fromHex("#ffffff") : theme.text.base}
                      flexGrow={1}
                      flexShrink={1}
                      minWidth={0}
                      wrapMode="none"
                      truncate
                    >
                      {item.title}
                    </text>
                    <text fg={RGBA.fromHex("#71717a")} flexShrink={0} wrapMode="none">
                      {item.file}:{item.lineStart}
                    </text>
                    <Show when={item.status !== "OPEN"}>
                      <text fg={RGBA.fromHex("#71717a")} flexShrink={0} wrapMode="none">
                        [{item.status}]
                      </text>
                    </Show>
                  </box>
                )
              }}
            </For>
          </box>

          {/* Details */}
          <Show when={selected()}>
            {(item) => (
              <box flexDirection="column" flexGrow={1} flexShrink={1} minWidth={0} gap={1}>
                <box flexDirection="row" gap={1}>
                  <text fg={severityColor(item().severity)} attributes={TextAttributes.BOLD} wrapMode="none">
                    [{item().severity}]
                  </text>
                  <text
                    fg={sourceColor(item().source)}
                    attributes={TextAttributes.BOLD}
                    wrapMode="none"
                  >
                    {sourceBadge(item().source)}
                  </text>
                  <text fg={RGBA.fromHex("#ffffff")} attributes={TextAttributes.BOLD} wrapMode="word">
                    {item().title}
                  </text>
                </box>
                <text fg={RGBA.fromHex("#71717a")} wrapMode="word">
                  {item().category} · {item().file}:{item().lineStart}
                  {item().lineEnd !== item().lineStart ? `-${item().lineEnd}` : ""} · source: {item().source} · status:{" "}
                  {item().status}
                </text>
                <box
                  backgroundColor={RGBA.fromHex("#161618")}
                  paddingLeft={1}
                  paddingRight={1}
                  border={["left"]}
                  borderColor={severityColor(item().severity)}
                >
                  <text fg={RGBA.fromHex("#e4e4e7")} wrapMode="word">
                    {item().snippet}
                  </text>
                </box>
                <text fg={theme.text.base} wrapMode="word">
                  <span style={{ fg: RGBA.fromHex("#71717a") }}>Risk: </span>
                  {item().description}
                </text>
                <text fg={theme.text.base} wrapMode="word">
                  <span style={{ fg: RGBA.fromHex("#38bdf8") }}>Fix: </span>
                  {item().recommendation}
                </text>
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
          enter/h <span style={{ fg: RGBA.fromHex("#71717a") }}>harden</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          i <span style={{ fg: RGBA.fromHex("#71717a") }}>ignore/reopen</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          m <span style={{ fg: RGBA.fromHex("#71717a") }}>mark fixed</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          r <span style={{ fg: RGBA.fromHex("#71717a") }}>re-scan</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          tab <span style={{ fg: RGBA.fromHex("#71717a") }}>filter</span>
        </text>
        <text fg={RGBA.fromHex("#ffffff")} wrapMode="none">
          esc <span style={{ fg: RGBA.fromHex("#71717a") }}>close</span>
        </text>
      </box>
    </box>
  )
}
