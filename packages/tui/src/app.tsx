import { existsSync } from "fs"
import path from "path"
import { render, useRenderer } from "@opentui/solid"
import { useTerminalDimensions } from "./util/terminal-dimensions"
import "./component/spinner-renderable"
import { Effect, Latch } from "effect"
import { Service, type Endpoint } from "@mitsucode/client/effect/service"
import { OpenCode, type SessionInfo } from "@mitsucode/client"
import { Global } from "@mitsucode/util/global"
import { noTimeoutFetch } from "@mitsucode/util/no-timeout-fetch"
import { ClipboardProvider, useClipboard } from "./context/clipboard"
import { LogProvider, type LogSink } from "./context/log"
import { ExitProvider, useExit } from "./context/exit"
import { EpilogueProvider } from "./context/epilogue"
import { epilogue, type SessionEpilogue } from "./util/presentation"
import { Selection } from "./util/selection"
import {
  CliRenderEvents,
  createCliRenderer,
  getTreeSitterClient,
  MouseButton,
  type CliRenderer,
  type CliRendererConfig,
  type ThemeMode,
} from "@opentui/core"
import { RouteProvider, useRoute } from "./context/route"
import {
  Switch,
  Match,
  createEffect,
  createMemo,
  ErrorBoundary,
  createSignal,
  onMount,
  onCleanup,
  batch,
  Show,
  on,
} from "solid-js"
import {
  TuiLifecycleProvider,
  TuiAppProvider,
  TuiPathsProvider,
  TuiStartupProvider,
  TuiTerminalEnvironmentProvider,
  useTuiApp,
  useTuiPaths,
  useTuiStartup,
  useTuiTerminalEnvironment,
  type TuiApp,
} from "./context/runtime"
import { DialogProvider, useDialog } from "./ui/dialog"
import { DialogIntegration } from "./component/dialog-integration"
import { ErrorComponent } from "./component/error-component"
import { PluginRouteMissing } from "./component/plugin-route-missing"
import { EditorContextProvider } from "./context/editor"
import { useEvent } from "./context/event"
import { ClientProvider, useClient } from "./context/client"
import { StartupLoading } from "./component/startup-loading"
import { DevToolsBar } from "./component/devtools-bar"
import { Reconnecting } from "./component/reconnecting"
import { MigrationOverlay } from "./component/migration-overlay"
import { DataProvider, useData } from "./context/data"
import { SessionTabsProvider, useSessionTabs } from "./context/session-tabs"
import { LocationProvider, useLocation } from "./context/location"
import { LocalProvider, useLocal } from "./context/local"
import { PermissionProvider } from "./context/permission"
import { DialogModel, openAfterSignIn } from "./component/dialog-model"
import { useConnected } from "./component/use-connected"
import { DialogMcp } from "./component/dialog-mcp"
import { DialogUsage } from "./component/usage"
import { DialogStatus } from "./component/dialog-status"
import { DialogConfig } from "./component/dialog-config"
import { DialogDebug } from "./component/dialog-debug"
import { DialogPair } from "./component/dialog-pair"
import { DialogHighlights } from "./component/dialog-highlights"
import { claim } from "./util/highlights"
import { DialogThemeList } from "./component/dialog-theme-list"
import { DialogLanguageList } from "./component/dialog-language-list"
import { DialogHelp } from "./ui/dialog-help"
import { DialogConfirm } from "./ui/dialog-confirm"
import { DialogAgent } from "./component/dialog-agent"
import { DialogSessionList } from "./component/dialog-session-list"
import { DialogOpen, DialogOpenKey, moveOpenSession } from "./component/dialog-open"
import { SessionTabs } from "./component/session-tabs"
import { clampSessionTabsWidth, sessionTabsFitVertically, SESSION_SIDEBAR_WIDTH } from "./ui/layout"
import { createPaneResize } from "./ui/pane-resize"
import { PaneResizeHandle } from "./ui/pane-resize-handle"
import { clickedLink } from "./ui/link"
import { ThemeErrorToast } from "./component/theme-error-toast"
import { createThemeSource, ThemeProvider, useTheme, useThemes } from "./context/theme"
import { Home } from "./routes/home"
import { PromptHistoryProvider } from "./prompt/history"
import { FrecencyProvider } from "./prompt/frecency"
import { PromptStashProvider } from "./prompt/stash"
import { Toast, ToastProvider, useToast } from "./ui/toast"
import { getGuardMode, setGuardMode } from "@mitsucode/core/mitsu/guardrails"
import {
  addAllowedRoot,
  addDenyPattern,
  getScopeConfig,
  initScopeConfig,
  setScopeMode,
} from "@mitsucode/core/mitsu/scope"
import {
  buildCompactDiff,
  buildDeepAuditPrompt,
  collectChangedFiles,
  collectWorkspaceFiles,
  runAutoAudit,
  runLocalProjectScan,
  setAutoAuditConfig,
} from "@mitsucode/core/mitsu/auto-audit"
import { executeInitCommand } from "@mitsucode/core/mitsu/project-init"
import { clearFixedFindings } from "@mitsucode/core/mitsu/findings-store"
import { formatContextReport } from "@mitsucode/core/mitsu/context-radar"
import { createManualCheckpoint } from "@mitsucode/core/mitsu/checkpoints"
import { exportAuditReportMd, exportSecurityReport } from "@mitsucode/core/mitsu/report"
import { runLocalProbe } from "@mitsucode/core/mitsu/probe"
import { installPreCommitHook } from "@mitsucode/core/mitsu/precommit-hook"
import {
  executeBackdropCommand,
  executeKatanaCommand,
  getBackdropConfig,
  subscribeBackdropConfig,
  triggerKatanaEvent,
  type BackdropMode,
} from "@mitsucode/core/mitsu/backdrop"
import { formatPinsReport, pinFile, unpinFile } from "@mitsucode/core/mitsu/context-pins"
import {
  evaluateVerifyLoopStep,
  getVerifyConfig,
  resetVerifyLoop,
  runVerification,
  setVerifyConfig,
  subscribeVerifyConfig,
} from "@mitsucode/core/mitsu/verify"
import { executeGitCommit, prepareCommit, prepareReview } from "@mitsucode/core/mitsu/git-workflow"
import { loadSlashMacros, renderMacroTemplate } from "@mitsucode/core/mitsu/macros"
import { FindingsOverlay } from "./component/findings-overlay"
import { MitsuBackdrop } from "./component/mitsu-backdrop"
import { TimeTravelOverlay } from "./component/time-travel-overlay"
import { sessionContextRadar } from "./util/context-radar"
import { isFallbackTitle } from "@mitsucode/util/session-title-fallback"
import * as Model from "./util/model"
import { ArgsProvider, useArgs, type Args } from "./context/args"
import { openUrl } from "@mitsucode/util/open"
import { PromptRefProvider, usePromptRef } from "./context/prompt"
import { Config, ConfigProvider, useConfig } from "./config"
import { newSessionLocation } from "./config/new-session-location"
import { UpdateNotificationProvider, useUpdateNotification, type UpdateSource } from "./context/update-notification"
import { PluginProvider, usePlugin, type PackageSource } from "./plugin/context"
import { localPluginDirectories } from "./plugin/discovery"
import { PluginRoute, Slot } from "./plugin/render"
import { CommandPaletteDialog } from "./component/command-palette"
import { COMMAND_PALETTE_COMMAND, Keymap, type KeymapCommand } from "./context/keymap"

import { DialogVariant } from "./component/dialog-variant"
import { destroyRenderer, setTerminalTitle } from "./util/renderer"
import { cliErrorMessage, errorFormat } from "./util/error"
import { AttentionProvider } from "./context/attention"
import { StorageProvider, useStorage } from "./context/storage"
import { SessionTerminalsProvider } from "./context/session-terminals"
import { ClientMcp } from "./context/client-mcp"
import { PanelProvider, usePanel } from "./context/panel"
import { MediaHost, MediaProvider, useMedia } from "./context/media"
import { SessionFrame } from "./component/session-frame"
import { createTuiClipboard } from "./clipboard"

// Stopped while the media viewer is open: it shows one session's media, over that session.
const appGlobalBindingCommands = ["session.list", "session.new", "open.menu"] as const

const sessionTabBindingCommands = [
  "session.tab.next",
  "session.tab.previous",
  "session.tab.next_unread",
  "session.tab.previous_unread",
  "session.tab.close",
  "session.tab.reopen",
  "session.tab.select.1",
  "session.tab.select.2",
  "session.tab.select.3",
  "session.tab.select.4",
  "session.tab.select.5",
  "session.tab.select.6",
  "session.tab.select.7",
  "session.tab.select.8",
  "session.tab.select.9",
  "session.tab.select.10",
] as const

const pinnedSessionBindingCommands = [
  "session.quick_switch.1",
  "session.quick_switch.2",
  "session.quick_switch.3",
  "session.quick_switch.4",
  "session.quick_switch.5",
  "session.quick_switch.6",
  "session.quick_switch.7",
  "session.quick_switch.8",
  "session.quick_switch.9",
] as const

const appBindingCommands = [
  "command.palette.show",
  "model.list",
  "model.cycle_recent",
  "model.cycle_recent_reverse",
  "model.cycle_favorite",
  "model.cycle_favorite_reverse",
  "agent.list",
  "mcp.list",
  "usage.show",
  "agent.cycle",
  "agent.cycle.reverse",
  "variant.cycle",
  "variant.list",
  "provider.connect",
  "opencode.settings",
  "opencode.status",
  "opencode.update",
  "server.pair",
  "service.restart",
  "location.reload",
  "opencode.debug",
  "theme.switch",
  "theme.switch_mode",
  "theme.mode.lock",
  "help.show",
  "docs.open",
  "diff.open",
  "app.debug",
  "app.console",
  "terminal.title.toggle",
  "app.toggle.animations",
  "app.toggle.file_context",
  "app.toggle.diffwrap",
  "app.toggle.paste_summary",
] as const

export type TuiInput = {
  app: TuiApp
  server: {
    endpoint: Endpoint
    storageKey?: string
    local?: boolean
    service?: {
      reconnect: (signal: AbortSignal) => Promise<Endpoint>
      restart: () => Promise<void>
    }
  }
  args: Args
  config: Config.Interface
  updater?: UpdateSource
  packages: PackageSource
  environment?: Readonly<Record<string, string>>
  terminalHandoff?: () => Promise<
    | {
        readonly renderer: CliRenderer
        readonly mode: ThemeMode | null
        readonly complete: () => void
      }
    | undefined
  >
  reconnectDelay?: number
  log?: LogSink
}

export const run = Effect.fn("Tui.run")(function* (input: TuiInput) {
  const log = input.log ?? (() => {})
  const global = yield* Global.Service
  const config = Config.resolve(yield* Effect.tryPromise(() => input.config.get()), {
    terminalSuspend: process.platform !== "win32",
  })
  const headers = Service.headers(input.server.endpoint)
  const options = {
    baseUrl: input.server.endpoint.url,
    headers,
    fetch: noTimeoutFetch,
  }
  const api = OpenCode.make(options)
  const location = yield* Effect.tryPromise(() => api.file.list({ location: { directory: process.cwd() } })).pipe(
    Effect.map((response) => response.location),
    Effect.catch(() => Effect.tryPromise(() => api.location.get())),
  )
  const directory = location.directory
  const pluginDirectories = yield* Effect.promise(() => localPluginDirectories(process.cwd(), global.config))
  const mediaDirectory = path.join(global.cache, "media")
  const handoff = input.terminalHandoff ? yield* Effect.promise(input.terminalHandoff) : undefined
  const managed = input.server.service
  const service = managed
    ? {
        reconnect: async (signal: AbortSignal) => {
          const endpoint = await managed.reconnect(signal)
          const next = { baseUrl: endpoint.url, headers: Service.headers(endpoint), fetch: noTimeoutFetch }
          return { api: OpenCode.make(next), url: endpoint.url, headers: next.headers }
        },
        restart: managed.restart,
      }
    : undefined
  const exit = {
    session: undefined as SessionEpilogue | undefined,
    updatedVersion: undefined as string | undefined,
    reason: undefined as unknown,
  }
  const result = yield* Effect.scoped(
    Effect.gen(function* () {
      const options = {
        externalOutputMode: "passthrough",
        targetFps: 60,
        gatherStats: false,
        exitOnCtrlC: false,
        useKittyKeyboard: {},
        autoFocus: false,
        openConsoleOnError: false,
        useMouse: config.mouse,
        // Kitty frames pass through files in TMPDIR, which on a disk costs writes; the runtime directory is in memory.
        environment: process.env.XDG_RUNTIME_DIR ? { TMPDIR: process.env.XDG_RUNTIME_DIR } : undefined,
        consoleOptions: {
          keyBindings: [{ name: "y", ctrl: true, action: "copy-selection" }],
        },
      } satisfies CliRendererConfig
      const renderer = yield* Effect.gen(function* () {
        if (handoff) {
          handoff.renderer.useMouse = options.useMouse
          return yield* Effect.acquireRelease(Effect.succeed(handoff.renderer), (renderer) =>
            Effect.promise(async () => {
              destroyRenderer(renderer)
              // closed rejects when the terminal is gone or the final flush times out; nothing is left to restore.
              await renderer.closed.catch(() => {})
            }),
          )
        }
        if (process.env.OPENCODE_DRIVE) {
          const { Drive } = yield* Effect.promise(() => import("@mitsucode/simulation/frontend"))
          return yield* Drive.create(options, input.app.version)
        }
        return yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => createCliRenderer(options),
            catch: (error) => (error instanceof Error ? error : new Error(String(error))),
          }),
          (renderer) =>
            Effect.promise(async () => {
              destroyRenderer(renderer)
              await renderer.closed.catch(() => {})
            }),
        )
      })
      renderer.setMaxListeners(15)
      const clipboard = yield* Effect.acquireRelease(
        Effect.sync(() => createTuiClipboard(renderer)),
        (clipboard) =>
          Effect.tryPromise(() => clipboard.dispose()).pipe(
            Effect.catch((error) => Effect.sync(() => log("error", "Failed to dispose TUI clipboard", { error }))),
          ),
      )
      const finalizers = new Set<() => Promise<void>>()
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          const results = await Promise.allSettled([...finalizers].reverse().map((finalizer) => finalizer()))
          results
            .filter((result): result is PromiseRejectedResult => result.status === "rejected")
            .forEach((result) => log("error", "Failed to dispose TUI resource", { error: result.reason }))
        }),
      )
      const shutdown = yield* Latch.make()
      const onSighup = () => destroyRenderer(renderer)
      yield* Effect.acquireRelease(
        Effect.sync(() => process.on("SIGHUP", onSighup)),
        () => Effect.sync(() => process.off("SIGHUP", onSighup)),
      )
      renderer.once("destroy", () => shutdown.openUnsafe())
      yield* Effect.tryPromise(async () => {
        const mode = handoff?.mode ?? (await renderer.waitForThemeMode(1000)) ?? "dark"
        if (renderer.isDestroyed) return

        await render(() => {
          return (
            <LogProvider log={log}>
              <ExitProvider
                exit={(reason) => {
                  if (renderer.isDestroyed) return
                  exit.reason = reason
                  destroyRenderer(renderer)
                }}
              >
                <EpilogueProvider
                  value={{
                    session: (value) => (exit.session = value),
                    updatedVersion: (version) => (exit.updatedVersion = version),
                  }}
                >
                  <TuiAppProvider value={input.app}>
                    <ErrorBoundary
                      fallback={(error, reset) => (
                        <ClipboardProvider value={clipboard}>
                          <ErrorComponent error={error} reset={reset} mode={mode} />
                        </ClipboardProvider>
                      )}
                    >
                      <TuiPathsProvider
                        value={{
                          cwd: process.cwd(),
                          home: global.home,
                          state: global.state,
                          worktree: global.data + "/worktree",
                        }}
                      >
                        <StorageProvider serverKey={input.server.storageKey}>
                          <TuiLifecycleProvider
                            value={{
                              add(finalizer) {
                                finalizers.add(finalizer)
                                return () => finalizers.delete(finalizer)
                              },
                            }}
                          >
                            <TuiTerminalEnvironmentProvider
                              value={{
                                platform: process.platform,
                                variables: input.environment,
                                localServer: input.server.local,
                              }}
                            >
                              <TuiStartupProvider
                                value={{
                                  initialRoute: process.env.OPENCODE_STORY
                                    ? {
                                        type: "plugin",
                                        id: "opencode.storybook",
                                        name: "storybook",
                                        // OPENCODE_STORY=1 opens the index; any other value opens that story.
                                        data:
                                          process.env.OPENCODE_STORY === "1"
                                            ? undefined
                                            : { story: process.env.OPENCODE_STORY },
                                      }
                                    : process.env.OPENCODE_ROUTE
                                      ? JSON.parse(process.env.OPENCODE_ROUTE)
                                      : undefined,
                                  skipInitialLoading: Boolean(process.env.OPENCODE_FAST_BOOT),
                                }}
                              >
                                <ClipboardProvider value={clipboard}>
                                  <ArgsProvider {...input.args}>
                                    <ConfigProvider
                                      config={config}
                                      service={input.config}
                                      options={{ terminalSuspend: process.platform !== "win32" }}
                                    >
                                      <Keymap.Provider>
                                        <ToastProvider>
                                          <RouteProvider
                                            initialRoute={
                                              input.args.continue
                                                ? {
                                                    type: "session",
                                                    sessionID: "dummy",
                                                  }
                                                : undefined
                                            }
                                          >
                                            <ClientProvider
                                              api={api}
                                              url={input.server.endpoint.url}
                                              headers={headers}
                                              service={service}
                                              reconnectDelay={input.reconnectDelay}
                                            >
                                              <PermissionProvider>
                                                <DataProvider directory={directory}>
                                                  <LocationProvider>
                                                    <SessionTabsProvider>
                                                      <SessionTerminalsProvider>
                                                        <ThemeProvider
                                                          mode={mode}
                                                          source={createThemeSource(global.config)}
                                                        >
                                                          <ThemeErrorToast />
                                                          <ClientMcp />
                                                          <LocalProvider>
                                                            <PromptStashProvider>
                                                              <PromptRefProvider>
                                                                <DialogProvider>
                                                                  <FrecencyProvider>
                                                                    <PromptHistoryProvider>
                                                                      <EditorContextProvider>
                                                                        <AttentionProvider>
                                                                          <UpdateNotificationProvider
                                                                            updater={input.updater}
                                                                          >
                                                                            <PanelProvider>
                                                                              <MediaProvider directory={mediaDirectory}>
                                                                                <PluginProvider
                                                                                  packages={input.packages}
                                                                                  directories={pluginDirectories}
                                                                                >
                                                                                  <App />
                                                                                </PluginProvider>
                                                                              </MediaProvider>
                                                                            </PanelProvider>
                                                                          </UpdateNotificationProvider>
                                                                        </AttentionProvider>
                                                                      </EditorContextProvider>
                                                                    </PromptHistoryProvider>
                                                                  </FrecencyProvider>
                                                                </DialogProvider>
                                                              </PromptRefProvider>
                                                            </PromptStashProvider>
                                                          </LocalProvider>
                                                        </ThemeProvider>
                                                      </SessionTerminalsProvider>
                                                    </SessionTabsProvider>
                                                  </LocationProvider>
                                                </DataProvider>
                                              </PermissionProvider>
                                            </ClientProvider>
                                          </RouteProvider>
                                        </ToastProvider>
                                      </Keymap.Provider>
                                    </ConfigProvider>
                                  </ArgsProvider>
                                </ClipboardProvider>
                              </TuiStartupProvider>
                            </TuiTerminalEnvironmentProvider>
                          </TuiLifecycleProvider>
                        </StorageProvider>
                      </TuiPathsProvider>
                    </ErrorBoundary>
                  </TuiAppProvider>
                </EpilogueProvider>
              </ExitProvider>
            </LogProvider>
          )
        }, renderer)
        if (handoff) {
          renderer.once(CliRenderEvents.FRAME, handoff.complete)
          renderer.requestRender()
        }
      })
      yield* shutdown.await
      return { session: exit.session, updatedVersion: exit.updatedVersion, reason: exit.reason }
    }),
  )
  yield* Effect.sync(() => {
    if (result.reason !== undefined)
      process.stderr.write((cliErrorMessage(result.reason) ?? errorFormat(result.reason)) + "\n")
    const text = epilogue({ session: result.session, updatedVersion: result.updatedVersion })
    if (text) process.stdout.write(text + "\n")
  })
})

function App() {
  const app = useTuiApp()
  const startup = useTuiStartup()
  const config = useConfig()
  const devtools = createMemo(() => config.data.debug?.devtools ?? app.channel === "local")
  const route = useRoute()
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const dialog = useDialog()
  const local = useLocal()
  const sessionTabs = useSessionTabs()
  const media = useMedia()
  const panels = usePanel()
  const keymap = Keymap.use()
  const event = useEvent()
  const client = useClient()
  const toast = useToast()
  const updater = useUpdateNotification()
  const theme = useTheme()
  const { mode, supports, setMode, locked, lock, unlock, afterPaint } = useThemes()
  const data = useData()
  const location = useLocation()
  const exit = useExit()
  const promptRef = usePromptRef()
  const plugins = usePlugin()
  const clipboard = useClipboard()
  const terminalEnvironment = useTuiTerminalEnvironment()
  let paletteTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  // OpenTUI draws Markdown prose natively, so the first thought or code fence would start the tree-sitter worker
  // and load the markdown grammars itself. Do that once the first frame is out, off the main thread.
  const warmHighlighter = async () => {
    if (disposed) return
    const client = getTreeSitterClient()
    await client.initialize()
    for (const filetype of ["markdown", "markdown_inline"]) {
      if (disposed) return
      await client.preloadParser(filetype)
    }
  }
  const afterFrame = () => {
    // The native writer can still be flushing the frame when FRAME fires. Keep OSC probes behind visible app output.
    paletteTimer = setTimeout(() => {
      afterPaint()
      warmHighlighter().catch(() => {})
    }, 50)
  }
  onMount(() => renderer.once(CliRenderEvents.FRAME, afterFrame))
  onCleanup(() => {
    disposed = true
    renderer.off(CliRenderEvents.FRAME, afterFrame)
    if (paletteTimer) clearTimeout(paletteTimer)
  })
  createEffect(() => {
    if (client.connection.status() !== "connected") return
    if (route.data.type !== "session") return
    const session = data.session.get(route.data.sessionID)
    if (!session) return
    if (data.session.creating(session.id)) return
    if (terminalEnvironment.variables === undefined) return
    void client.api.session
      .environment({ sessionID: session.id, variables: terminalEnvironment.variables })
      .catch(toast.error)
  })
  const [layout, updateLayout] = useStorage().store<{ verticalTabsWidth?: number }>("layout", {
    initial: { verticalTabsWidth: SESSION_SIDEBAR_WIDTH },
  })
  const tabsResize = createPaneResize({
    value: () => layout.verticalTabsWidth ?? SESSION_SIDEBAR_WIDTH,
    defaultValue: () => SESSION_SIDEBAR_WIDTH,
    clamp: (width) => clampSessionTabsWidth(width, dimensions().width),
    fromMouse: (event) => event.x + 1,
    contains: (event, width) => event.x >= width - 1 && event.x <= width,
    onCommit: (width) => {
      void updateLayout((draft) => {
        draft.verticalTabsWidth = width
      }).catch((error) => console.error("Failed to persist TUI layout", error))
    },
  })
  const [openSessions, setOpenSessions] = createSignal<SessionInfo[]>([])
  // Toast once when an MCP server enters a failed or needs-auth state so the user knows to act,
  // without having to open the status panel. Tracking the last alerted status avoids re-toasting
  // the same problem on every refresh while still re-alerting if the state changes.
  const mcpAlerted: Record<string, string> = {}
  createEffect(() => {
    for (const server of data.location.mcp.server.list() ?? []) {
      const status = server.status
      if (status.status !== "failed" && status.status !== "needs_auth") {
        delete mcpAlerted[server.name]
        continue
      }
      if (mcpAlerted[server.name] === status.status) continue
      mcpAlerted[server.name] = status.status
      if (status.status === "needs_auth")
        toast.show({
          variant: "warning",
          title: "MCP server needs authentication",
          message: `Connect "${server.name}" to use its tools.`,
          action: { label: "Open MCP servers", run: () => keymap.dispatch("mcp.list") },
        })
      else
        toast.show({
          variant: "error",
          title: `MCP server failed: ${server.name}`,
          message: "Run /mcps to view details.",
          action: { label: "Open MCP servers", run: () => keymap.dispatch("mcp.list") },
        })
    }
  })

  const copyOnSelectEnabled = () =>
    (config.data.terminal?.copy ?? (process.platform === "win32" ? "manual" : "select")) === "select"

  // Selection copy/dismiss must precede both app bindings and the terminal pane's raw key forwarding.
  const offSelectionKeys = keymap.intercept(
    "key",
    ({ event }) => {
      Selection.handleSelectionKey(renderer, toast, event, clipboard, copyOnSelectEnabled())
    },
    { priority: 101 },
  )
  onCleanup(() => {
    offSelectionKeys()
  })

  // Wire up console copy-to-clipboard via opentui's onCopySelection callback
  renderer.console.onCopySelection = async (text: string) => {
    if (!text || text.length === 0) return

    await clipboard
      .write(text)
      .then(() => toast.show({ message: "Copied to clipboard", variant: "info" }))
      .catch(toast.error)

    renderer.clearSelection()
  }
  const terminalTitleEnabled = () => config.data.terminal?.title ?? true
  const pasteSummaryEnabled = () => config.data.prompt?.paste !== "full"
  const tabsVertical = () =>
    config.data.tabs.layout === "vertical" && sessionTabsFitVertically(dimensions().width, tabsResize.size())
  const tabsAvailable = () => sessionTabs.enabled() && sessionTabs.tabs().length > 0 && route.data.type !== "plugin"
  const fullscreenPanel = () =>
    route.data.type === "session" &&
    panels.current()?.sessionID === route.data.sessionID &&
    panels.presentation() === "fullscreen"
  const tabsVisible = () => tabsAvailable() && !fullscreenPanel()
  const verticalTabsVisible = () => tabsVisible() && tabsVertical()

  // Measure the prospective split layout, even while full-screen hides the tabs.
  createEffect(() => panels.setWidth(dimensions().width - (tabsAvailable() && tabsVertical() ? tabsResize.size() : 0)))
  createEffect(() => {
    const current = panels.current()
    if (!current || (route.data.type === "session" && route.data.sessionID === current.sessionID)) return
    panels.close()
  })

  createEffect(() => {
    renderer.useMouse = config.data.mouse
  })

  let active: { id: string; title?: string } | undefined
  // Update terminal window title based on current route and session
  createEffect(() => {
    const session = route.data.type === "session" ? data.session.get(route.data.sessionID) : undefined
    if (session) active = { id: session.id, title: session.title }
    if (!terminalTitleEnabled()) return

    if (route.data.type === "home") {
      setTerminalTitle(renderer, "MitsuCode")
      return
    }

    if (route.data.type === "session") {
      const title = session?.title
      if (!title || isFallbackTitle(title)) {
        setTerminalTitle(renderer, "MitsuCode")
        return
      }

      setTerminalTitle(renderer, `MitsuCode — ${title.length > 40 ? title.slice(0, 37) + "…" : title}`)
      return
    }

    if (route.data.type === "plugin") {
      setTerminalTitle(renderer, `MitsuCode — ${route.data.name}`)
    }
  })

  const args = useArgs()
  const startupText = args.sessionID || args.continue ? args.takePrompt() : undefined
  const startupPrompt = startupText ? { text: startupText, files: [], agents: [], pasted: [] } : undefined
  onMount(() => {
    batch(() => {
      if (args.agent) local.agent.set(args.agent)
      if (args.model) {
        const { providerID, modelID } = Model.parse(args.model)
        if (!providerID || !modelID)
          return toast.show({
            variant: "warning",
            message: `Invalid model format: ${args.model}`,
            duration: 3000,
          })
        local.model.set({ providerID, modelID }, { recent: true })
      }
      if (args.sessionID && !args.fork) {
        route.navigate({
          type: "session",
          sessionID: args.sessionID,
          prompt: startupPrompt,
        })
      }
    })
  })

  let continued = false
  createEffect(() => {
    if (continued || !args.continue) return
    continued = true
    const location = data.location.default()
    void client.api.session
      .list({
        limit: 1,
        order: "desc",
        parentID: null,
        archived: false,
        directory: location.directory,
      })
      .then((response) => {
        const match = response.data[0]?.id
        if (!match) return
        if (!args.fork) {
          route.navigate({ type: "session", sessionID: match, prompt: startupPrompt })
          return
        }
        void client.api.session
          .fork({ sessionID: match })
          .then((result) => route.navigate({ type: "session", sessionID: result.id, prompt: startupPrompt }))
          .catch(toast.error)
      })
      .catch(toast.error)
  })

  // Handle --session with --fork once.
  let forked = false
  createEffect(() => {
    if (forked || !args.sessionID || !args.fork) return
    forked = true
    void client.api.session
      .fork({ sessionID: args.sessionID })
      .then((result) => route.navigate({ type: "session", sessionID: result.id, prompt: startupPrompt }))
      .catch(toast.error)
  })

  // Opens the release highlights once after an update, but only into an idle home screen during startup.
  const storage = useStorage()
  const paths = useTuiPaths()
  let highlighted = false
  createEffect(() => {
    if (highlighted || !plugins.ready() || client.connection.status() !== "connected") return
    highlighted = true
    const items = app.highlights ?? []
    if (config.data.highlights === false) return
    if (route.data.type !== "home" || dialog.stack.length > 0 || promptRef.current?.current.text) return
    if (args.prompt || args.continue || args.sessionID || args.newSessionID) return
    if (process.env.OPENCODE_DRIVE || process.env.OPENCODE_STORY || process.env.OPENCODE_ROUTE) return
    void claim(storage, {
      version: app.version,
      count: items.length,
      history: existsSync(path.join(paths.state, "prompt-history.jsonl")),
    })
      .then((show) => {
        if (show && dialog.stack.length === 0)
          dialog.replace(() => <DialogHighlights version={app.version} items={items} />)
      })
      .catch(toast.error)
  })

  const [backdropEnabled, setBackdropEnabled] = createSignal(getBackdropConfig().theme !== "none")
  onCleanup(
    subscribeBackdropConfig((cfg) => {
      setBackdropEnabled(cfg.theme !== "none")
    }),
  )
  const [autoVerifyEnabled, setAutoVerifyEnabled] = createSignal(getVerifyConfig().autoVerify)
  onCleanup(
    subscribeVerifyConfig((cfg) => {
      setAutoVerifyEnabled(cfg.autoVerify)
    }),
  )
  const backdropMode = createMemo<BackdropMode>(() => {
    const agent = local.agent.current()
    const id = (agent?.id ?? "").toLowerCase()
    const name = (agent?.name ?? "").toLowerCase()
    if (name === "sec-audit" || id === "plan") return "Sec-Audit"
    if (id === "exploit-dev" || name === "exploit-dev") return "Exploit-Dev"
    if (id === "exploiter" || name === "exploiter") return "Exploiter"
    if (id === "opsec" || name === "opsec") return "OPSEC"
    if (id === "critic" || name === "critic") return "Critic"
    return "Vibe-Build"
  })
  const backdropStreaming = createMemo(() => {
    if (route.data.type !== "session") return false
    return data.session.status(route.data.sessionID) === "running"
  })

  const connected = useConnected()
  const appCommands = createMemo(() =>
    [
      {
        name: COMMAND_PALETTE_COMMAND,
        title: "Show command palette",
        category: "System",
        palette: undefined,
        run: () => {
          dialog.replace(() => <CommandPaletteDialog />)
        },
      },
      {
        name: "session.list",
        title: "Switch session",
        category: "Session",
        suggested: data.session.list().length > 0,
        slash: { name: "sessions", aliases: ["resume", "continue"] },
        run: () => {
          dialog.replace(() => <DialogSessionList />)
        },
      },
      {
        name: "session.new",
        title: "New session",
        suggested: route.data.type === "session",
        category: "Session",
        slash: { name: "new" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.new_location,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "session.clear",
        title: "Clear session",
        category: "Session",
        slash: { name: "clear" },
        run: () => {
          const model = local.model.current()
          const agent = local.agent.current()
          const current =
            route.data.type === "session"
              ? (data.session.get(route.data.sessionID)?.location ?? location.ref)
              : undefined
          sessionTabs.close()
          route.navigate({
            type: "home",
            location: newSessionLocation(
              config.data.session.new_location,
              data.location.default().directory,
              current,
              location.error?.location,
            ),
          })
          if (agent) local.agent.set(agent.id)
          if (model) local.model.set(model)
          dialog.clear()
        },
      },
      {
        name: "open.menu",
        title: "Open session or project",
        category: "Session",
        slash: { name: "open", aliases: ["projects", "project"] },
        run: () => {
          if (dialog.key === DialogOpenKey) return
          dialog.replace(() => <DialogOpen sessions={openSessions()} onLoad={setOpenSessions} />, undefined, {
            key: DialogOpenKey,
            size: "large",
          })
        },
      },
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `session.quick_switch.${i + 1}`,
        title: `Switch to session in quick slot ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: () => !sessionTabs.enabled(),
        run: () => local.session.quickSwitch(i + 1),
      })),
      {
        name: "session.tab.next",
        title: "Next tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(1),
      },
      {
        name: "session.tab.previous",
        title: "Previous tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycle(-1),
      },
      {
        name: "session.tab.next_unread",
        title: "Next unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(1),
      },
      {
        name: "session.tab.previous_unread",
        title: "Previous unread tab",
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.cycleUnread(-1),
      },
      {
        name: "session.tab.close",
        title: "Close tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.close(),
      },
      {
        name: "session.tab.reopen",
        title: "Reopen closed tab",
        category: "Session",
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.reopen(),
      },
      ...Array.from({ length: 10 }, (_, i) => ({
        name: `session.tab.select.${i + 1}`,
        title: `Switch to tab ${i + 1}`,
        category: "Session",
        palette: undefined,
        enabled: sessionTabs.enabled,
        run: () => sessionTabs.selectIndex(i),
      })),
      {
        name: "model.list",
        title: "Switch model",
        suggested: true,
        category: "Agent",
        slash: { name: "models" },
        run: () => {
          dialog.replace(() => <DialogModel />)
        },
      },
      {
        name: "model.cycle_recent",
        title: "Model cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(1)
        },
      },
      {
        name: "model.cycle_recent_reverse",
        title: "Model cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycle(-1)
        },
      },
      {
        name: "model.cycle_favorite",
        title: "Favorite cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(1)
        },
      },
      {
        name: "model.cycle_favorite_reverse",
        title: "Favorite cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.model.cycleFavorite(-1)
        },
      },
      {
        name: "agent.list",
        title: "Switch agent",
        category: "Agent",
        slash: { name: "agents" },
        run: () => {
          dialog.replace(() => <DialogAgent />)
        },
      },
      {
        name: "usage.show",
        title: "View usage",
        category: "Agent",
        slash: { name: "usage" },
        run: () => {
          dialog.replace(() => <DialogUsage />)
        },
      },
      {
        name: "mcp.list",
        title: "MCP servers",
        category: "Agent",
        slash: { name: "mcps" },
        run: () => {
          dialog.replace(() => <DialogMcp />)
        },
      },
      {
        name: "agent.cycle",
        title: "Agent cycle",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(1)
        },
      },
      {
        name: "variant.cycle",
        title: "Variant cycle",
        category: "Agent",
        run: () => {
          local.model.variant.cycle()
        },
      },
      {
        name: "variant.list",
        title: "Switch model variant",
        category: "Agent",
        palette: local.model.variant.list().length === 0 ? undefined : (true as const),
        slash: { name: "variants", aliases: ["thinking", "effort"] },
        run: () => {
          if (local.model.variant.list().length === 0) {
            return toast.show({
              title: "No variants available",
              message: "The current model does not support any variants.",
              variant: "info",
            })
          }
          dialog.replace(() => <DialogVariant />)
        },
      },
      {
        name: "agent.cycle.reverse",
        title: "Agent cycle reverse",
        category: "Agent",
        palette: undefined,
        run: () => {
          local.agent.move(-1)
        },
      },
      {
        name: "provider.connect",
        title: "Connect an integration",
        suggested: !connected(),
        slash: { name: "connect", aliases: ["login", "auth"] },
        run: () => {
          dialog.replace(() => (
            <DialogIntegration onConnected={(integrationID) => openAfterSignIn(local, dialog, integrationID)} />
          ))
        },
        category: "Integration",
      },
      ...(app.highlights?.length
        ? [
            {
              name: "opencode.highlights",
              title: "Show release highlights",
              slash: { name: "highlights" },
              run: () => dialog.replace(() => <DialogHighlights version={app.version} items={app.highlights ?? []} />),
              category: "System",
            },
          ]
        : []),
      {
        name: "opencode.settings",
        title: "Open settings",
        suggested: true,
        slash: { name: "settings" },
        run: () => {
          dialog.replace(() => <DialogConfig />)
        },
        category: "System",
      },
      {
        name: "opencode.status",
        title: "View server status",
        slash: { name: "server-status" },
        run: () => {
          dialog.replace(() => <DialogStatus />)
        },
        category: "System",
      },
      ...(updater.open
        ? [
            {
              name: "opencode.update",
              title: "Update OpenCode",
              slash: { name: "update" },
              run: () => updater.open?.("manual"),
              category: "System",
            },
          ]
        : []),
      {
        name: "server.pair",
        title: "Pair device",
        slash: { name: "pair", aliases: ["web"] },
        run: () => {
          dialog.replace(() => <DialogPair />)
        },
        category: "System",
      },
      ...(client.restart
        ? [
            {
              name: "service.restart",
              title: "Restart service",
              slash: { name: "restart" },
              run: async () => {
                const restart = client.restart
                if (!restart) return
                dialog.clear()
                toast.show({ variant: "info", message: "Restarting service…", duration: 30000 })
                // restart resolves once the replacement service is healthy; the
                // event stream reattaches through the reconnect loop.
                await restart()
                  .then(() => toast.show({ variant: "success", message: "Service restarted" }))
                  .catch(toast.error)
              },
              category: "System",
            },
          ]
        : []),
      {
        name: "location.reload",
        title: "Reload configuration",
        slash: { name: "reload" },
        run: async () => {
          dialog.clear()
          toast.show({ variant: "info", message: "Reloading configuration…", duration: 30000 })
          await client.api.location
            .reload()
            .then(() => {
              toast.show({ variant: "success", message: "Configuration reloaded" })
            })
            .catch(toast.error)
        },
        category: "System",
      },
      {
        name: "opencode.debug",
        title: "View debug info",
        slash: { name: "debug" },
        run: () => {
          dialog.replace(() => <DialogDebug />)
        },
        category: "System",
      },
      {
        name: "theme.switch",
        title: "Switch theme",
        slash: { name: "themes" },
        run: () => {
          dialog.replace(() => <DialogThemeList />)
        },
        category: "System",
      },
      {
        name: "mitsu.lang",
        title: "Switch response & UI language (/lang [auto|<code>|list])",
        slash: { name: "lang", aliases: ["language", "locale"], arguments: true as const },
        category: "System",
        run: (input?: string) => {
          const arg = (input ?? "").trim()
          if (!arg) {
            dialog.replace(() => <DialogLanguageList />)
            return
          }
          void import("@mitsucode/core/mitsu/i18n").then((mod) => {
            const lower = arg.toLowerCase()
            const active = mod.getActiveLanguage()
            if (lower === "list" || lower === "ls" || lower === "status") {
              toast.show({
                variant: "info",
                title: mod.tMitsu("lang.toast.list.title", active, {
                  count: mod.ALL_OPENCODE_LOCALES.length,
                  active,
                }),
                message: mod.formatLanguageList(),
                duration: 10000,
              })
              return
            }
            const parsed = mod.parseLanguageSetting(arg)
            if (!parsed) {
              toast.show({
                variant: "error",
                title: mod.tMitsu("lang.toast.invalid.title", active, { input: arg }),
                message: mod.tMitsu("lang.toast.invalid.message", active),
                duration: 6000,
              })
              return
            }
            const saved = mod.saveLanguageConfig(parsed)
            const desc = saved.language === "auto" ? undefined : mod.getLocaleDescriptor(saved.language)
            const label = desc ? `${desc.nativeName} (${desc.code})` : "Auto"
            toast.show({
              variant: "success",
              title: mod.tMitsu("lang.toast.updated.title", saved.language, { label }),
              message:
                saved.language === "auto"
                  ? mod.tMitsu("lang.toast.updated.auto", saved.language)
                  : mod.tMitsu("lang.toast.updated.fixed", saved.language, { label }),
              duration: 5000,
            })
          })
        },
      },
      {
        name: "theme.switch_mode",
        title: mode() === "dark" ? "Switch to light mode" : "Switch to dark mode",
        palette: undefined,
        enabled: () => supports(mode() === "dark" ? "light" : "dark"),
        run: () => {
          setMode(mode() === "dark" ? "light" : "dark")
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "theme.mode.lock",
        title: locked() ? "Unlock theme mode" : "Lock theme mode",
        palette: undefined,
        run: () => {
          if (locked()) unlock()
          else lock()
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "mitsu.guard",
        title: "Command guardrails (status | on | strict | off)",
        slash: { name: "guard", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const raw = (input ?? "").trim()
          const parts = raw.toLowerCase().split(/\s+/).filter(Boolean)
          const arg = parts[0] ?? ""
          if (arg === "hook" && parts[1] === "install") {
            const res = installPreCommitHook(dir)
            toast.show({
              variant: res.ok ? "success" : "error",
              title: res.ok ? "Pre-commit guard installed" : "Pre-commit hook failed",
              message: res.message,
              duration: 8000,
            })
            return
          }
          if (!arg || arg === "status") {
            const current = getGuardMode(dir)
            const desc =
              current === "ON"
                ? "DANGER blocked, WARN asks confirmation"
                : current === "STRICT"
                  ? "DANGER blocked, WARN + write/network ask confirmation"
                  : "Guardrails disabled"
            toast.show({ variant: "info", title: `GUARD: ${current}`, message: desc })
            return
          }
          if (arg === "on" || arg === "strict" || arg === "off") {
            const next = arg.toUpperCase() as "ON" | "STRICT" | "OFF"
            setGuardMode(next, dir)
            toast.show({
              variant: next === "OFF" ? "warning" : "success",
              title: `GUARD: ${next}`,
              message: `Command guardrails switched to ${next}.`,
            })
            return
          }
          toast.show({
            variant: "warning",
            title: "Usage: /guard",
            message: "Expected: /guard status | on | strict | off | hook install",
          })
        },
      },
      {
        name: "mitsu.scope",
        title: "Scope manager: targets (add|remove|list|clear) & filesystem (status|lock|unlock|allow|deny|init)",
        slash: { name: "scope", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [sub = "status", ...rest] = trimmed.split(/\s+/)
          const cmd = sub.toLowerCase()
          const value = rest.join(" ").trim()

          if (cmd === "add" || cmd === "remove" || cmd === "list" || cmd === "clear") {
            void import("@mitsucode/core/mitsu/target-scope").then((mod) => {
              if (cmd === "list") {
                toast.show({
                  variant: "info",
                  title: "Authorized Audit Scope",
                  message: mod.formatTargetScopeList(dir),
                  duration: 8000,
                })
                return
              }
              if (cmd === "clear") {
                const res = mod.clearTargetScope(dir)
                toast.show({ variant: "warning", title: "Target Scope Cleared", message: res.message })
                return
              }
              if (!value) {
                toast.show({
                  variant: "warning",
                  title: `Usage: /scope ${cmd} <domain|ip|cidr|url>`,
                  message: "Specify a target domain, IP, CIDR, or URL.",
                })
                return
              }
              const res = cmd === "add" ? mod.addTargetToScope(dir, value) : mod.removeTargetFromScope(dir, value)
              toast.show({
                variant: res.ok ? "success" : "warning",
                title: cmd === "add" ? "Scope Target Added" : "Scope Target Removed",
                message: res.message,
                duration: 7000,
              })
            })
            return
          }

          if (!trimmed || cmd === "status") {
            const cfg = getScopeConfig(dir)
            toast.show({
              variant: "info",
              title: `SCOPE: ${cfg.mode}`,
              message: `Roots: ${cfg.allowedRoots.join(", ")} · Deny: ${cfg.denyPaths.length} · RO: ${cfg.readOnlyPaths.length}`,
            })
            return
          }
          if (cmd === "lock") {
            setScopeMode(dir, "LOCKED")
            toast.show({ variant: "success", title: "SCOPE: LOCKED", message: "Workspace boundary & secret protection active." })
            return
          }
          if (cmd === "unlock") {
            setScopeMode(dir, "UNLOCKED")
            toast.show({
              variant: "warning",
              title: "SCOPE: UNLOCKED",
              message: "Scope restrictions lifted; out-of-workspace access is still logged.",
            })
            return
          }
          if (cmd === "init") {
            initScopeConfig(dir)
            toast.show({ variant: "success", title: "Scope initialized", message: "Saved .mitsucode/scope.json" })
            return
          }
          if (cmd === "allow" && value) {
            const cfg = addAllowedRoot(dir, value)
            toast.show({
              variant: "success",
              title: `SCOPE: ${cfg.mode}`,
              message: `Added allowed root: ${value}`,
            })
            return
          }
          if (cmd === "deny" && value) {
            addDenyPattern(dir, value)
            toast.show({
              variant: "info",
              title: "Scope deny rule added",
              message: `Denied pattern: ${value}`,
            })
            return
          }
          toast.show({
            variant: "warning",
            title: "Usage: /scope",
            message: "Expected: /scope add <target> | remove <target> | list | clear | status | lock | unlock | allow <path> | deny <pattern> | init",
          })
        },
      },
      {
        name: "mitsu.osint",
        title: "OSINT & Recon — passive asset inventory (DNS/RDAP/TLS/CT/HTTP/profiles) — 0 tokens (/osint <target>)",
        slash: { name: "osint", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const target = (input ?? "").trim()
          if (!target) {
            toast.show({
              variant: "warning",
              title: "Usage: /osint <domain|url|ip|@username>",
              message: "Passive 0-token OSINT & Recon inventory.",
            })
            return
          }
          toast.show({ variant: "info", title: "Running /osint...", message: `OSINT & Recon for ${target} [0 tokens]` })
          void import("@mitsucode/core/mitsu/osint")
            .then((mod) => mod.runPassiveOsint(dir, target))
            .then((report) => {
              if (report.summary.critical > 0 || report.summary.high > 0) {
                triggerKatanaEvent("alert")
              }
              toast.show({
                variant: report.findings.length > 0 ? "warning" : "success",
                title: "OSINT & Recon [0 tokens]",
                message: report.message,
                duration: 9000,
              })
              if (report.findings.length > 0) {
                dialog.setSize("xlarge")
                dialog.replace(() => <FindingsOverlay />)
              }
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "OSINT failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.pentest",
        title: "Web/API Pentest — headers, CORS, methods, GraphQL, exposed paths, redirects — 0 tokens (/pentest <url>)",
        slash: { name: "pentest", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const target = (input ?? "").trim()
          if (!target) {
            toast.show({
              variant: "warning",
              title: "Usage: /pentest <url>",
              message: "Runs authorized web/API pentest on localhost or targets added via `/scope add <target>`.",
            })
            return
          }
          void import("@mitsucode/core/mitsu/audit-web")
            .then((mod) => mod.runAuditWeb(dir, target))
            .then((report) => {
              if (report.summary.critical > 0 || report.summary.high > 0) {
                triggerKatanaEvent("alert")
              }
              toast.show({
                variant: report.blocked || !report.ok ? "error" : report.findings.length > 0 ? "warning" : "success",
                title: report.blocked ? "Blocked by GUARD/Scope" : "Web/API Pentest [0 tokens]",
                message: report.message,
                duration: 9000,
              })
              if (report.ok && report.findings.length > 0) {
                if (report.findings.some((f) => f.severity === "CRITICAL" || f.severity === "HIGH")) {
                  triggerKatanaEvent("alert")
                }
                dialog.setSize("xlarge")
                dialog.replace(() => <FindingsOverlay />)
              }
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "Pentest failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.jwt",
        title: "JWT Security Inspector — decode header/payload, alg/exp & sensitive claims (/jwt <token>)",
        slash: { name: "jwt", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const token = (input ?? "").trim()
          if (!token) {
            toast.show({ variant: "warning", title: "Usage: /jwt <token>", message: "Paste a JWT to inspect locally." })
            return
          }
          void import("@mitsucode/core/mitsu/audit-web").then((mod) => {
            const report = mod.inspectJwt(token, dir)
            toast.show({
              variant: !report.ok ? "error" : report.issues.length > 0 ? "warning" : "success",
              title: "JWT Inspector [0 tokens]",
              message: report.message,
              duration: 9000,
            })
          })
        },
      },
      {
        name: "mitsu.tools",
        title: "Pentest & OSINT CLI Tools availability in $PATH (/tools)",
        slash: { name: "tools" },
        category: "Pentest & OPSEC",
        run: () => {
          void import("@mitsucode/core/mitsu/tools-bridge").then((mod) => {
            const status = mod.formatToolsStatus(mod.detectDiagnosticTools())
            toast.show({
              variant: "info",
              title: status.title,
              message: status.message,
              duration: 9000,
            })
          })
        },
      },
      {
        name: "mitsu.findings",
        title: "Security findings panel",
        bind: "ctrl+f",
        slash: { name: "findings", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const arg = (input ?? "").trim().toLowerCase()
          if (arg === "clear") {
            const remaining = clearFixedFindings(dir)
            toast.show({
              variant: "success",
              title: "Findings cleared",
              message: `Removed FIXED/IGNORED entries. ${remaining.length} OPEN remaining.`,
            })
            return
          }
          dialog.setSize("xlarge")
          dialog.replace(() => <FindingsOverlay />)
        },
      },
      {
        name: "mitsu.scan",
        title: "Instant local security scan — 0 tokens (/scan)",
        slash: { name: "scan" },
        category: "Security",
        run: () => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          void runLocalProjectScan(dir)
            .then((report) => {
              if (report.summary.critical > 0 || report.summary.high > 0) {
                triggerKatanaEvent("alert")
              }
              toast.show({
                variant: report.summary.total === 0 ? "success" : "warning",
                title: "Local Sec-Audit [0 tokens]",
                message: report.message,
                duration: 8000,
              })
              dialog.setSize("xlarge")
              dialog.replace(() => <FindingsOverlay />)
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "Local scan failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.init",
        title: "Generate project passport MITSU.md (/init [--force])",
        slash: { name: "init", arguments: true as const },
        category: "System",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          try {
            const res = executeInitCommand(dir, input)
            toast.show({
              variant: res.variant,
              title: res.title,
              message: res.message,
              duration: 8000,
            })
          } catch (error) {
            toast.show({
              variant: "error",
              title: "Init MITSU.md failed",
              message: error instanceof Error ? error.message : String(error),
            })
          }
        },
      },
      {
        name: "mitsu.audit",
        title: "Security audit (diff | deep | file <path> | on | off)",
        slash: { name: "audit", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [sub = "diff", ...rest] = trimmed.split(/\s+/)
          const cmd = sub.toLowerCase()
          const arg = rest.join(" ").trim()

          if (cmd === "on") {
            setAutoAuditConfig(dir, { autoAudit: true })
            toast.show({ variant: "success", title: "Auto-Audit: ON", message: "Automatic security scan enabled after edits." })
            return
          }
          if (cmd === "off") {
            setAutoAuditConfig(dir, { autoAudit: false })
            toast.show({ variant: "warning", title: "Auto-Audit: OFF", message: "Automatic security scan disabled." })
            return
          }
          if (cmd === "file") {
            if (!arg) {
              toast.show({ variant: "warning", title: "Usage: /audit file <path>", message: "Provide a file path to scan." })
              return
            }
            void runAutoAudit(dir, { files: [arg] }).then((report) => {
              toast.show({
                variant: report.summary.total === 0 ? "success" : "warning",
                title: "MitsuCode Audit",
                message: report.message,
              })
            })
            return
          }
          if (cmd === "deep") {
            const changed = collectChangedFiles(dir)
            const files = changed.length > 0 ? changed : collectWorkspaceFiles(dir)
            void runAutoAudit(dir, { files }).then((report) => {
              toast.show({
                variant: report.summary.total === 0 ? "info" : "warning",
                title: "MitsuCode Deep Audit",
                message: report.message,
              })
              const diff = buildCompactDiff(dir, files)
              if (diff.trim() && promptRef.current) {
                promptRef.current.set({ text: buildDeepAuditPrompt(diff), files: [], agents: [], pasted: [] })
                promptRef.current.submit()
              }
            })
            return
          }
          // Default: /audit or /audit diff
          const changed = collectChangedFiles(dir)
          const files = changed.length > 0 ? changed : collectWorkspaceFiles(dir)
          void runAutoAudit(dir, { files })
            .then((report) => {
              if (report.summary.critical > 0 || report.summary.high > 0) {
                triggerKatanaEvent("alert")
              }
              toast.show({
                variant: report.summary.total === 0 ? "success" : "warning",
                title: "MitsuCode Audit",
                message: report.message,
              })
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "MitsuCode Audit failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.ctx",
        title: "Context Radar (status | compact)",
        slash: { name: "ctx", aliases: ["context"], arguments: true as const },
        category: "System",
        run: (input?: string) => {
          const arg = (input ?? "").trim().toLowerCase()
          if (arg === "compact") {
            if (route.data.type === "session") {
              keymap.dispatch("session.compact")
              return
            }
            toast.show({ variant: "info", title: "Context Radar", message: "No active session to compact." })
            return
          }
          const activeRoute = route.data
          const sessionID = activeRoute.type === "session" ? activeRoute.sessionID : undefined
          const activeLoc = location.ref ?? data.location.default()
          const session = sessionID ? data.session.get(sessionID) : undefined
          const msgs = sessionID ? data.session.message.list(sessionID) : []
          const models = activeLoc ? data.location.model.list(activeLoc) : []
          const currentModel = local.model.current()
          const { stats, modelLabel } = sessionContextRadar({
            messages: msgs,
            models,
            activeModel: currentModel,
            boundary: session?.revert?.messageID,
          })
          toast.show({
            variant: stats.zone === "CRITICAL" ? "error" : stats.zone === "WARN" ? "warning" : "info",
            title: `Context Radar · CTX ${stats.percent}% ${stats.bar}`,
            message: formatContextReport(stats, modelLabel),
            duration: 9000,
          })
        },
      },
      {
        name: "mitsu.timetravel",
        title: "Time-Travel checkpoints & rollback",
        bind: "ctrl+t",
        slash: { name: "rollback" },
        category: "Security",
        run: () => {
          dialog.setSize("xlarge")
          dialog.replace(() => <TimeTravelOverlay />)
        },
      },
      {
        name: "mitsu.checkpoint",
        title: "Create manual checkpoint (/checkpoint [label])",
        slash: { name: "checkpoint", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const label = (input ?? "").trim() || "Manual checkpoint"
          try {
            const files = collectChangedFiles(dir)
            const agentName = local.agent.current()?.name ?? "Vibe-Build"
            const record = createManualCheckpoint(dir, label, { files, mode: agentName })
            toast.show({
              variant: "success",
              title: `Checkpoint saved (${record.id})`,
              message: `"${record.promptSummary}" · ${record.files.length} file(s)`,
            })
          } catch (error) {
            toast.show({
              variant: "error",
              title: "Checkpoint failed",
              message: error instanceof Error ? error.message : String(error),
            })
          }
        },
      },
      {
        name: "mitsu.doctor",
        title: "Run MitsuCode v1.0.0 self-diagnostics (/doctor)",
        slash: { name: "doctor" },
        category: "System",
        run: () => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          toast.show({ variant: "info", title: "Running /doctor...", message: "Checking providers, tools, Docker & hooks." })
          void import("@mitsucode/core/mitsu/doctor")
            .then(async (mod) => {
              const report = await mod.runDoctor(dir)
              const summary = mod.formatDoctorToast(report)
              toast.show({
                variant: "success",
                title: summary.title,
                message: summary.message,
                duration: 10000,
              })
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "Doctor failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.deps",
        title: "Dependency CVE (OSV.dev) & Docker security audit — 0 tokens (/deps)",
        slash: { name: "deps" },
        category: "Security",
        run: () => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          toast.show({
            variant: "info",
            title: "Running /deps audit...",
            message: "Checking manifests via OSV.dev (6s timeout, 1h cache) + local Docker rules [0 tokens].",
            duration: 4000,
          })
          void import("@mitsucode/core/mitsu/deps-docker")
            .then((mod) => mod.runDepsAndDockerAudit(dir))
            .then((report) => {
              if (report.summary.critical > 0 || report.summary.high > 0) {
                triggerKatanaEvent("alert")
              }
              toast.show({
                variant: report.summary.total === 0 ? "success" : "warning",
                title: "DEPS + DOCKER Audit [0 tokens]",
                message: report.message,
                duration: 9000,
              })
              dialog.setSize("xlarge")
              dialog.replace(() => <FindingsOverlay />)
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "DEPS audit failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.probe",
        title: "Localhost-only live DAST HTTP prober — 0 tokens (/probe <http://localhost:PORT>)",
        slash: { name: "probe", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const target = (input ?? "").trim()
          if (!target) {
            toast.show({
              variant: "warning",
              title: "Usage: /probe <url>",
              message: "Provide a localhost URL, e.g. /probe http://localhost:3000 (external hosts are blocked).",
            })
            return
          }
          void runLocalProbe(dir, target)
            .then((report) => {
              if (report.blocked) {
                toast.show({
                  variant: "error",
                  title: "PROBE Blocked by GUARD",
                  message: report.message,
                  duration: 9000,
                })
                return
              }
              toast.show({
                variant: !report.ok ? "error" : report.findings.length === 0 ? "success" : "warning",
                title: "Local DAST Probe [0 tokens]",
                message: report.message,
                duration: 9000,
              })
              if (report.ok && report.findings.length > 0) {
                if (report.findings.some((f) => f.severity === "CRITICAL" || f.severity === "HIGH")) {
                  triggerKatanaEvent("alert")
                }
                dialog.setSize("xlarge")
                dialog.replace(() => <FindingsOverlay />)
              }
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "Probe failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.audit-report",
        title: "Export all findings + Engagement State to SECURITY_AUDIT.md or HTML (/audit-report [--html])",
        slash: { name: "audit-report", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          if ((input ?? "").includes("--html")) {
            void import("@mitsucode/core/mitsu/report-html")
              .then((mod) => {
                const res = mod.generateHtmlSecurityReport(dir, {
                  redactSecrets: (input ?? "").includes("--redact-secrets"),
                })
                toast.show({ variant: "success", title: "HTML Security Report", message: res.message, duration: 9000 })
              })
              .catch((error) => {
                toast.show({
                  variant: "error",
                  title: "HTML Security Report failed",
                  message: error instanceof Error ? error.message : String(error),
                })
              })
            return
          }
          void import("@mitsucode/core/mitsu/audit-state")
            .then((auditMod) => {
              const state = auditMod.loadAuditState()
              const stateSection =
                state.hosts.length + state.vulns.length + state.creds.length + state.sessions.length > 0
                  ? auditMod.formatAuditStateMarkdown(state)
                  : undefined
              const exported = exportAuditReportMd(dir, new Date(), stateSection)
              toast.show({
                variant:
                  exported.data.verdict === "CRITICAL RISK"
                    ? "error"
                    : exported.data.verdict === "NEEDS HARDENING"
                      ? "warning"
                      : "success",
                title: "SECURITY_AUDIT.md exported",
                message: exported.summary,
                duration: 9000,
              })
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "Audit report export failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.status",
        title: "Show Engagement State overview, autonomy mode & sandbox status (/status)",
        slash: { name: "status" },
        category: "Pentest & OPSEC",
        run: () => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          void Promise.all([
            import("@mitsucode/core/mitsu/audit-state"),
            import("@mitsucode/core/mitsu/autonomy"),
            import("@mitsucode/core/mitsu/sandbox"),
          ]).then(([auditMod, modeMod, sandboxMod]) => {
            const state = auditMod.loadAuditState()
            const mode = modeMod.getAutonomyMode(dir)
            const sb = sandboxMod.getSandboxConfig(dir)
            toast.show({
              variant: "info",
              title: `Engagement Status (${state.name})`,
              message: `${auditMod.formatAuditSummaryToast(state)} · Mode: ${mode.toUpperCase()} · Sandbox: ${sb.enabled ? "ON" : "OFF"}`,
              duration: 9000,
            })
          })
        },
      },
      {
        name: "mitsu.hosts",
        title: "List discovered hosts & open ports in Engagement State (/hosts)",
        slash: { name: "hosts" },
        category: "Pentest & OPSEC",
        run: () => {
          void import("@mitsucode/core/mitsu/audit-state").then((mod) => {
            const state = mod.loadAuditState()
            const msg =
              state.hosts.length === 0
                ? "No hosts recorded yet. Run /osint, /tools, or parse nmap output."
                : state.hosts
                    .map((h) => `${h.host}${h.ports.length ? ` [${h.ports.map((p) => p.port).join(",")}]` : ""}`)
                    .join(" · ")
            toast.show({ variant: "info", title: `Engagement Hosts (${state.hosts.length})`, message: msg, duration: 9000 })
          })
        },
      },
      {
        name: "mitsu.vulns",
        title: "List tracked vulnerabilities in Engagement State (/vulns)",
        slash: { name: "vulns" },
        category: "Pentest & OPSEC",
        run: () => {
          void import("@mitsucode/core/mitsu/audit-state").then((mod) => {
            const state = mod.loadAuditState()
            const msg =
              state.vulns.length === 0
                ? "No vulnerabilities recorded in Engagement State."
                : state.vulns.map((v) => `[${v.severity}/${v.status}] ${v.title} (${v.host})`).slice(0, 6).join(" · ")
            toast.show({ variant: state.vulns.length ? "warning" : "success", title: `Engagement Vulns (${state.vulns.length})`, message: msg, duration: 9000 })
          })
        },
      },
      {
        name: "mitsu.creds",
        title: "List exposed secrets/keys tracked in Engagement State (/creds)",
        slash: { name: "creds" },
        category: "Pentest & OPSEC",
        run: () => {
          void import("@mitsucode/core/mitsu/audit-state").then((mod) => {
            const state = mod.loadAuditState()
            const msg =
              state.creds.length === 0
                ? "No exposed project secrets/keys recorded."
                : state.creds.map((c) => `[${c.type}/${c.status}] ${c.source}: ${c.maskedValue}`).slice(0, 6).join(" · ")
            toast.show({ variant: state.creds.length ? "warning" : "success", title: `Tracked Secret Leaks (${state.creds.length})`, message: msg, duration: 9000 })
          })
        },
      },
      {
        name: "mitsu.engagement",
        title: "Manage pentest engagements & persistent Engagement State (/engagement [new|use|list|export])",
        slash: { name: "engagement", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const [sub = "list", ...rest] = (input ?? "").trim().split(/\s+/)
          const cmd = sub.toLowerCase()
          const name = rest.join("-").trim()
          void import("@mitsucode/core/mitsu/audit-state").then((mod) => {
            if (cmd === "new" && name) {
              const s = mod.createAudit(name)
              toast.show({ variant: "success", title: "Engagement Created", message: mod.formatAuditSummaryToast(s) })
              return
            }
            if (cmd === "use" && name) {
              const s = mod.useAudit(name)
              toast.show({ variant: "success", title: "Active Engagement Switched", message: mod.formatAuditSummaryToast(s) })
              return
            }
            if (cmd === "export") {
              const s = mod.loadAuditState()
              const exported = exportAuditReportMd(dir, new Date(), mod.formatAuditStateMarkdown(s))
              toast.show({ variant: "success", title: "Engagement Exported", message: exported.summary, duration: 9000 })
              return
            }
            const list = mod.listAudits()
            const active = mod.getActiveAuditName()
            toast.show({
              variant: "info",
              title: `Engagements (active: ${active})`,
              message: list.length ? list.join(", ") : "No saved engagements yet. Use /engagement new <name>.",
              duration: 8000,
            })
          })
        },
      },
      {
        name: "mitsu.mode",
        title: "Switch engagement autonomy mode (/mode [guided|auto|free])",
        slash: { name: "mode", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const arg = (input ?? "").trim().toLowerCase()
          void import("@mitsucode/core/mitsu/autonomy").then((mod) => {
            if (arg === "guided" || arg === "auto" || arg === "free") {
              mod.setAutonomyMode(dir, arg)
              toast.show({
                variant: "success",
                title: `Autonomy Mode: ${arg.toUpperCase()}`,
                message: mod.describeAutonomyMode(arg),
                duration: 7000,
              })
              return
            }
            const cur = mod.getAutonomyMode(dir)
            toast.show({
              variant: "info",
              title: `Autonomy Mode: ${cur.toUpperCase()}`,
              message: `${mod.describeAutonomyMode(cur)} (Usage: /mode guided | auto | free)`,
              duration: 7000,
            })
          })
        },
      },
      {
        name: "mitsu.sandbox",
        title: "Docker OPSEC execution sandbox (/sandbox [on|off|status])",
        slash: { name: "sandbox", arguments: true as const },
        category: "Pentest & OPSEC",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const arg = (input ?? "").trim().toLowerCase()
          void import("@mitsucode/core/mitsu/sandbox").then((mod) => {
            if (arg === "on" || arg === "off") {
              const cfg = mod.setSandboxEnabled(dir, arg === "on")
              const docker = mod.checkDockerStatus()
              toast.show({
                variant: cfg.enabled && !docker.available ? "warning" : "success",
                title: `Sandbox: ${cfg.enabled ? "ON" : "OFF"}`,
                message: `${docker.message} · image=${cfg.image} · network=${cfg.network} · read-only`,
                duration: 8000,
              })
              return
            }
            const cfg = mod.getSandboxConfig(dir)
            const docker = mod.checkDockerStatus()
            toast.show({
              variant: "info",
              title: `Sandbox: ${cfg.enabled ? "ON" : "OFF"}`,
              message: `${docker.message} · image=${cfg.image} · cpus=${cfg.cpus} · mem=${cfg.memory}`,
              duration: 8000,
            })
          })
        },
      },
      {
        name: "mitsu.report",
        title: "Export Security Audit Report (/report [md|json|html [path] [--theme dark|light] [--redact-secrets]])",
        slash: { name: "report", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const raw = (input ?? "").trim()
          const tokens = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
          const unq = (s: string) => s.replace(/^["']|["']$/g, "")
          const first = (tokens[0] ?? "md").toLowerCase()
          if (first === "html") {
            let outputPath: string | undefined
            let title: string | undefined
            let client: string | undefined
            let theme: "dark" | "light" = "dark"
            const redactSecrets = raw.includes("--redact-secrets")
            for (let i = 1; i < tokens.length; i++) {
              const t = unq(tokens[i]!)
              if (t === "--title" && tokens[i + 1]) title = unq(tokens[++i]!)
              else if (t === "--client" && tokens[i + 1]) client = unq(tokens[++i]!)
              else if (t === "--theme" && tokens[i + 1]) theme = unq(tokens[++i]!).toLowerCase() === "light" ? "light" : "dark"
              else if (!t.startsWith("-") && !outputPath) outputPath = t
            }
            void import("@mitsucode/core/mitsu/report-html")
              .then((mod) => {
                const res = mod.generateHtmlSecurityReport(dir, { outputPath, title, client, theme, redactSecrets })
                toast.show({ variant: "success", title: "HTML Report Exported", message: res.message, duration: 9000 })
              })
              .catch((error) => {
                toast.show({
                  variant: "error",
                  title: "HTML Report failed",
                  message: error instanceof Error ? error.message : String(error),
                })
              })
            return
          }
          const format = first === "json" ? "json" : "md"
          try {
            const exported = exportSecurityReport(dir, format)
            toast.show({
              variant: exported.data.verdict === "CRITICAL RISK" ? "error" : exported.data.verdict === "NEEDS HARDENING" ? "warning" : "success",
              title: `Security Report (${format.toUpperCase()})`,
              message: exported.summary,
              duration: 9000,
            })
          } catch (error) {
            toast.show({
              variant: "error",
              title: "Security Report failed",
              message: error instanceof Error ? error.message : String(error),
            })
          }
        },
      },
      {
        name: "mitsu.pin",
        title: "Pin file to protected context (/pin <path>)",
        slash: { name: "pin", arguments: true as const },
        category: "Context",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const target = (input ?? "").trim()
          if (!target) {
            const report = formatPinsReport(dir)
            toast.show({ variant: report.variant, title: report.title, message: report.message, duration: 7000 })
            return
          }
          const res = pinFile(dir, target)
          toast.show({ variant: res.variant, title: res.title, message: res.message, duration: 6000 })
        },
      },
      {
        name: "mitsu.unpin",
        title: "Unpin file from context (/unpin <path|--all>)",
        slash: { name: "unpin", arguments: true as const },
        category: "Context",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const res = unpinFile(dir, input ?? "")
          toast.show({ variant: res.variant, title: res.title, message: res.message, duration: 6000 })
        },
      },
      {
        name: "mitsu.pins",
        title: "List pinned context files (/pins)",
        slash: { name: "pins" },
        category: "Context",
        run: () => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const res = formatPinsReport(dir)
          toast.show({ variant: res.variant, title: res.title, message: res.message, duration: 7000 })
        },
      },
      {
        name: "mitsu.map",
        title: "Local repository symbol map — 0 tokens (/map [refresh|stats])",
        slash: { name: "map", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          void import("@mitsucode/core/mitsu/symbol-map")
            .then((mod) => {
              const res = mod.runMapCommand(dir, input)
              toast.show({
                variant: "info",
                title: res.title,
                message: res.message,
                duration: 9000,
              })
            })
            .catch((error) => {
              toast.show({
                variant: "error",
                title: "Symbol Map failed",
                message: error instanceof Error ? error.message : String(error),
              })
            })
        },
      },
      {
        name: "mitsu.sprint",
        title: "Ultra-concise Hyper-Dev sprint mode (/sprint <task> | on | off)",
        slash: { name: "sprint", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const sessionKey = route.data.type === "session" ? route.data.sessionID : dir
          const trimmed = (input ?? "").trim()
          const lower = trimmed.toLowerCase()
          void import("@mitsucode/core/mitsu/sprint").then((mod) => {
            if (!trimmed || lower === "toggle") {
              const next = mod.toggleSprintMode(sessionKey)
              toast.show({
                variant: next ? "success" : "warning",
                title: `Sprint Mode: ${next ? "ON" : "OFF"}`,
                message: next
                  ? "Ultra-concise mode active: parallel reads, batch multi_edit, auto /scan + /verify."
                  : "Sprint Mode disabled.",
              })
              return
            }
            if (lower === "on" || lower === "off") {
              const next = mod.setSprintMode(sessionKey, lower === "on")
              toast.show({
                variant: next ? "success" : "warning",
                title: `Sprint Mode: ${next ? "ON" : "OFF"}`,
                message: next ? "Sprint Mode enabled for this session." : "Sprint Mode disabled.",
              })
              return
            }
            mod.setSprintMode(sessionKey, true)
            const composer = promptRef.current
            if (composer) {
              composer.set({ text: mod.buildSprintPrompt(trimmed), files: [], agents: [], pasted: [] })
              composer.submit()
              toast.show({
                variant: "info",
                title: "Sprint Started",
                message: "Parallel context + batch edits + instant /scan & /verify.",
                duration: 5000,
              })
            } else {
              toast.show({
                variant: "warning",
                title: "Sprint Mode ON",
                message: "Open a session prompt to dispatch sprint tasks.",
              })
            }
          })
        },
      },
      {
        name: "mitsu.live",
        title: "Live dev-server watcher & auto-fix (/live [start [cmd]|stop|status|logs|fix])",
        slash: { name: "live", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [rawSub, ...rest] = trimmed.split(/\s+/)
          const sub = (rawSub ?? "status").toLowerCase()
          const arg = rest.join(" ").trim()
          void import("@mitsucode/core/mitsu/live").then(async (mod) => {
            const mgr = mod.getLiveServerManager(dir)
            if (sub === "start") {
              try {
                const state = mgr.start({
                  cwd: dir,
                  command: arg || undefined,
                  onError: (err, shouldAutoFix) => {
                    toast.show({
                      variant: "error",
                      title: `LIVE: error (${err.language})`,
                      message: err.summary.slice(0, 140),
                      duration: 6000,
                    })
                    if (shouldAutoFix && promptRef.current) {
                      void mod.buildLiveAutoFixPrompt(dir, err).then((fixPrompt) => {
                        const composer = promptRef.current
                        if (composer) {
                          composer.set({ text: fixPrompt, files: [], agents: [], pasted: [] })
                          composer.submit()
                        }
                      })
                    }
                  },
                })
                toast.show({
                  variant: "success",
                  title: mod.formatLiveStatusBadge(state) ?? "LIVE: running",
                  message: `Started: ${state.command} (Auto-Fix: ${state.autoFix ? "ON" : "OFF"})`,
                  duration: 5000,
                })
              } catch (err) {
                toast.show({
                  variant: "error",
                  title: "LIVE start failed",
                  message: err instanceof Error ? err.message : String(err),
                })
              }
              return
            }
            if (sub === "stop") {
              mgr.stop()
              toast.show({
                variant: "warning",
                title: "LIVE: stopped",
                message: "Dev server process group terminated cleanly.",
              })
              return
            }
            if (sub === "logs") {
              const lines = mgr.getLogs(25)
              toast.show({
                variant: "info",
                title: `LIVE Logs (${lines.length} lines)`,
                message: lines.length > 0 ? lines.slice(-10).join("\n") : "No logs captured yet.",
                duration: 8000,
              })
              return
            }
            if (sub === "peek") {
              const peekMod = await import("@mitsucode/core/mitsu/peek")
              const peekMgr = peekMod.getPeekManager()
              const next = arg.toLowerCase() === "off" ? false : arg.toLowerCase() === "on" ? true : !peekMgr.getState().liveSync
              peekMgr.setLiveSync(next)
              toast.show({
                variant: next ? "success" : "warning",
                title: `LIVE + /peek Sync: ${next ? "ON" : "OFF"}`,
                message: next ? "Browser telemetry will auto-check for console/network errors on dev-server updates." : "LIVE + /peek sync disabled.",
              })
              return
            }
            if (sub === "autofix") {
              const next = arg.toLowerCase() === "off" ? false : arg.toLowerCase() === "on" ? true : !mgr.getState().autoFix
              mgr.setAutoFix(next)
              toast.show({
                variant: next ? "success" : "warning",
                title: `LIVE Auto-Fix: ${next ? "ON" : "OFF"}`,
                message: next ? "Runtime/build errors will trigger automatic /map-guided fixes (max 3/error)." : "Auto-Fix paused. Use /live fix manually.",
              })
              return
            }
            if (sub === "fix") {
              const st = mgr.getState()
              if (!st.lastError) {
                toast.show({ variant: "info", title: "LIVE Fix", message: "No runtime or build errors recorded." })
                return
              }
              const fixPrompt = await mod.buildLiveAutoFixPrompt(dir, st.lastError)
              const composer = promptRef.current
              if (composer) {
                composer.set({ text: fixPrompt, files: [], agents: [], pasted: [] })
                composer.submit()
                toast.show({ variant: "info", title: "LIVE Fix Dispatched", message: st.lastError.summary.slice(0, 120) })
              }
              return
            }
            const st = mgr.getState()
            const badge = mod.formatLiveStatusBadge(st) ?? "LIVE: stopped"
            toast.show({
              variant: st.status === "error" ? "error" : st.status === "running" ? "success" : "info",
              title: badge,
              message: st.command
                ? `cmd: ${st.command} | Auto-Fix: ${st.autoFix ? "ON" : "OFF"} | fixes: ${st.fixAttempts}/${st.maxFixAttempts}`
                : "Not running. Use /live start [cmd].",
            })
          })
        },
      },
      {
        name: "mitsu.swarm",
        title: "Parallel git worktree agents (/swarm [--race] <task> | status | diff <id> | merge <id> | clean)",
        slash: { name: "swarm", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [rawSub, ...rest] = trimmed.split(/\s+/)
          const sub = (rawSub ?? "status").toLowerCase()
          const arg = rest.join(" ").trim()
          void import("@mitsucode/core/mitsu/swarm").then(async (mod) => {
            try {
              if (!trimmed || sub === "status") {
                const session = mod.getSwarmSession(dir)
                if (!session) {
                  toast.show({
                    variant: "info",
                    title: "Swarm Status",
                    message: "No active swarm. Start one with /swarm <task> or /swarm --race <task>.",
                  })
                  return
                }
                await Promise.all(session.workers.map((w) => mod.evaluateSwarmWorker(w, { skipVerify: true })))
                toast.show({
                  variant: "info",
                  title: `Swarm (${session.mode.toUpperCase()})`,
                  message: mod.formatSwarmStatusTable(session),
                  duration: 9000,
                })
                return
              }
              if (sub === "diff") {
                if (!arg) {
                  toast.show({ variant: "warning", title: "Swarm Diff", message: "Usage: /swarm diff <id>" })
                  return
                }
                const diff = mod.getSwarmDiff(dir, arg)
                toast.show({
                  variant: "info",
                  title: `Swarm Diff: ${arg}`,
                  message: diff.slice(0, 600),
                  duration: 9000,
                })
                return
              }
              if (sub === "merge") {
                if (!arg) {
                  toast.show({ variant: "warning", title: "Swarm Merge", message: "Usage: /swarm merge <id>" })
                  return
                }
                const res = mod.mergeSwarmWorktree(dir, arg)
                toast.show({ variant: "success", title: "Swarm Merged", message: res.message, duration: 7000 })
                return
              }
              if (sub === "clean") {
                const res = mod.cleanSwarmWorktrees(dir)
                toast.show({ variant: "success", title: "Swarm Cleaned", message: res.message })
                return
              }

              const isRace = sub === "--race" || trimmed.startsWith("--race ")
              const task = isRace ? trimmed.replace(/^--race\s+/i, "").trim() : trimmed
              if (!task) {
                toast.show({ variant: "warning", title: "Swarm", message: "Provide a task: /swarm [--race] <task>" })
                return
              }
              const session = mod.createSwarmWorktrees(dir, task, { mode: isRace ? "race" : "split" })
              toast.show({
                variant: "success",
                title: `Swarm Started (${session.mode.toUpperCase()})`,
                message: `Created ${session.workers.length} isolated worktree(s) in .mitsu/worktrees/. Run /swarm status to inspect.`,
                duration: 7000,
              })
            } catch (err) {
              toast.show({
                variant: "error",
                title: "Swarm Error",
                message: err instanceof Error ? err.message : String(err),
              })
            }
          })
        },
      },
      {
        name: "mitsu.blueprint",
        title: "Single-shot project scaffold (/blueprint <idea> [--stack <name>] [--force])",
        slash: { name: "blueprint", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          void import("@mitsucode/core/mitsu/blueprint").then(async (mod) => {
            if (!trimmed) {
              toast.show({
                variant: "info",
                title: "Blueprint Scaffolding",
                message: `Usage: /blueprint <idea> [--stack ${mod.SUPPORTED_BLUEPRINT_STACKS.join("|")}] [--force]`,
                duration: 7000,
              })
              return
            }
            const res = await mod.generateBlueprint(dir, trimmed)
            if (res.blockedByGuard) {
              toast.show({
                variant: "warning",
                title: "Blueprint Blocked by GUARD",
                message: res.summary,
                duration: 7000,
              })
              return
            }
            toast.show({
              variant: res.ok ? "success" : "error",
              title: `Blueprint Ready (${res.stack})`,
              message: res.summary,
              duration: 9000,
            })
          })
        },
      },
      {
        name: "mitsu.tone",
        title: "Toggle direct no-lecture agent tone (direct / standard)",
        category: "Agent",
        run: () => {
          void import("@mitsucode/core/mitsu/agent-config").then((mod) => {
            const next = mod.toggleAgentTone()
            toast.show({
              variant: "success",
              title: `Agent Tone: ${next.tone.toUpperCase()}`,
              message:
                next.tone === "direct"
                  ? "Direct technical style active (no disclaimers or lectures)."
                  : "Standard tone active.",
            })
          })
        },
      },
      {
        name: "mitsu.unrestricted-prompt",
        title: "Toggle core DIRECT_EXECUTION_DIRECTIVE (unrestrictedPrompt)",
        category: "Agent",
        run: () => {
          void import("@mitsucode/core/mitsu/agent-config").then((mod) => {
            const next = mod.toggleUnrestrictedPrompt()
            toast.show({
              variant: next.unrestrictedPrompt ? "success" : "warning",
              title: `DIRECT_EXECUTION_DIRECTIVE: ${next.unrestrictedPrompt ? "ON" : "OFF"}`,
              message: next.unrestrictedPrompt
                ? "Core direct execution directive embedded in default system prompt and subagents."
                : "Core direct execution directive disabled.",
            })
          })
        },
      },
      {
        name: "mitsu.local-preset",
        title: "Local / Unfiltered models preset (Ollama / LM Studio / vLLM auto-detect)",
        category: "Agent",
        run: () => {
          void import("@mitsucode/core/mitsu/agent-config").then(async (mod) => {
            const res = await mod.detectLocalUnfilteredPreset()
            toast.show({
              variant: res.availableModels.length > 0 ? "success" : "info",
              title: "Local / Unfiltered Models",
              message:
                res.availableModels.length > 0
                  ? `${res.summary}\nModels: ${res.availableModels.slice(0, 6).join(", ")}`
                  : res.summary,
              duration: 8000,
            })
          })
        },
      },
      {
        name: "mitsu.verify",
        title: "Run local project verification & auto-repair (/verify [on|off|status|<cmd>])",
        slash: { name: "verify", arguments: true as const },
        category: "Turbo-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const lower = trimmed.toLowerCase()
          if (lower === "on" || lower === "off") {
            const next = setVerifyConfig({ autoVerify: lower === "on" })
            toast.show({
              variant: next.autoVerify ? "success" : "warning",
              title: `Auto-Verify: ${next.autoVerify ? "ON" : "OFF"}`,
              message: next.autoVerify
                ? `Auto-Verify enabled (up to ${next.maxIterations} self-repair iterations).`
                : "Auto-Verify disabled.",
            })
            return
          }
          if (lower === "status") {
            const cfg = getVerifyConfig()
            toast.show({
              variant: "info",
              title: `Auto-Verify: ${cfg.autoVerify ? "ON" : "OFF"}`,
              message: `Max repair iterations: ${cfg.maxIterations}. Run /verify to verify now.`,
            })
            return
          }
          const sessionKey = route.data.type === "session" ? route.data.sessionID : dir
          if (trimmed) resetVerifyLoop(sessionKey)
          const result = runVerification(dir, trimmed ? { customCommand: trimmed } : undefined)
          const cfg = getVerifyConfig()
          const decision = evaluateVerifyLoopStep(sessionKey, result, cfg.maxIterations)
          if (decision.action === "pass") {
            triggerKatanaEvent("glint")
            toast.show({ variant: "success", title: "Verified [0 tokens]", message: decision.message, duration: 7000 })
            return
          }
          if (decision.action === "no-checks") {
            toast.show({ variant: "info", title: "Verify", message: decision.message, duration: 7000 })
            return
          }
          if (decision.action === "limit-reached") {
            toast.show({ variant: "error", title: "Verify limit reached", message: decision.message, duration: 9000 })
            return
          }
          if (decision.prompt && promptRef.current) {
            toast.show({
              variant: "warning",
              title: `Verify failed (${decision.iteration}/${decision.maxIterations})`,
              message: decision.message,
              duration: 7000,
            })
            promptRef.current.set({ text: decision.prompt, files: [], agents: [], pasted: [] })
            promptRef.current.submit()
          } else {
            toast.show({ variant: "error", title: "Verify failed", message: result.summary, duration: 8000 })
          }
        },
      },
      {
        name: "mitsu.verify.toggle",
        title: autoVerifyEnabled() ? "Disable Auto-Verify" : "Enable Auto-Verify",
        category: "Turbo-Dev",
        run: () => {
          const next = setVerifyConfig({ autoVerify: !autoVerifyEnabled() })
          toast.show({
            variant: next.autoVerify ? "success" : "warning",
            title: `Auto-Verify: ${next.autoVerify ? "ON" : "OFF"}`,
            message: next.autoVerify
              ? `Auto-Verify enabled (max ${next.maxIterations} iterations).`
              : "Auto-Verify disabled.",
          })
          dialog.clear()
        },
      },
      {
        name: "mitsu.review",
        title: "Local /scan + targeted git diff code review (/review)",
        slash: { name: "review" },
        category: "Turbo-Dev",
        run: () => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const prep = prepareReview(dir)
          if (!prep.ok) {
            toast.show({ variant: "warning", title: "Review", message: prep.message, duration: 6000 })
            return
          }
          toast.show({
            variant: prep.localFindings.length > 0 ? "warning" : "info",
            title: "Diff Review",
            message: prep.message,
            duration: 7000,
          })
          if (promptRef.current) {
            promptRef.current.set({ text: prep.prompt, files: [], agents: [], pasted: [] })
            promptRef.current.submit()
          }
        },
      },
      {
        name: "mitsu.commit",
        title: "Scan staged changes + Conventional Commit (/commit [hint])",
        slash: { name: "commit", arguments: true as const },
        category: "Turbo-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const prep = prepareCommit(dir, input)
          if (prep.blocked) {
            toast.show({
              variant: "error",
              title: "Commit blocked — secrets/CRITICAL detected",
              message: prep.message,
              duration: 10000,
            })
            dialog.setSize("xlarge")
            dialog.replace(() => <FindingsOverlay />)
            return
          }
          if (!prep.ok) {
            toast.show({ variant: "warning", title: "Commit", message: prep.message, duration: 7000 })
            return
          }
          dialog.replace(() => (
            <DialogConfirm
              title="Confirm git commit"
              message={`Message:\n${prep.suggestedMessage}\n\nStaged (${prep.stagedFiles.length}):\n${prep.diffStat}`}
              label={{ confirm: "Commit", cancel: "Cancel" }}
              onConfirm={() => {
                const res = executeGitCommit(dir, prep.suggestedMessage)
                toast.show({
                  variant: res.ok ? "success" : "error",
                  title: res.ok ? "Committed" : "Commit failed",
                  message: res.message,
                  duration: 7000,
                })
              }}
            />
          ))
        },
      },
      ...(() => {
        const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
        return loadSlashMacros(dir).map((macro) => ({
          name: `mitsu.macro.${macro.name}`,
          title: `${macro.title} (/${macro.name})`,
          description: `${macro.description} [${macro.scope}]`,
          slash: { name: macro.name, arguments: true as const },
          category: "Macros",
          run: (input?: string) => {
            const rendered = renderMacroTemplate(macro.template, { workspaceRoot: dir, args: input })
            if (!promptRef.current) {
              toast.show({
                variant: "warning",
                title: `Macro /${macro.name}`,
                message: "Open a session or prompt to execute macro.",
              })
              return
            }
            promptRef.current.set({ text: rendered, files: [], agents: [], pasted: [] })
            promptRef.current.submit()
          },
        }))
      })(),
      {
        name: "mitsu.peek",
        title: "Browser telemetry & frontend auto-fix (/peek [url|stop|console|network|shot|fix])",
        slash: { name: "peek", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [rawSub = ""] = trimmed.split(/\s+/)
          const sub = rawSub.toLowerCase()
          void import("@mitsucode/core/mitsu/peek").then(async (mod) => {
            const mgr = mod.getPeekManager()
            if (sub === "stop") {
              await mgr.stop()
              toast.show({ variant: "warning", title: "/peek stopped", message: "Headless browser terminated cleanly." })
              return
            }
            if (sub === "console" || sub === "network") {
              const events = mgr.getEvents(sub)
              toast.show({
                variant: "info",
                title: `/peek ${sub} (${events.length})`,
                message: mod.formatPeekEventsReport(events, `/peek ${sub}`),
                duration: 9000,
              })
              return
            }
            if (sub === "shot" || sub === "screenshot") {
              const res = await mgr.captureScreenshot(dir)
              toast.show({ variant: res.ok ? "success" : "warning", title: "/peek screenshot", message: res.message, duration: 7000 })
              return
            }
            if (sub === "fix") {
              const cur = local.model.current()
              const activeLoc = location.ref ?? data.location.default()
              const modelInfo = cur && activeLoc ? data.location.model.list(activeLoc)?.find((m) => m.providerID === cur.providerID && m.id === cur.modelID) : undefined
              const supportsVision = !Array.isArray(modelInfo?.capabilities?.input) || modelInfo.capabilities.input.includes("image")
              const plan = await mgr.buildFixPlan(dir, { supportsVision })
              if (!plan.ok || !plan.prompt) {
                toast.show({ variant: "warning", title: "/peek fix", message: plan.message })
                return
              }
              const composer = promptRef.current
              if (composer) {
                composer.set({ text: plan.prompt, files: [], agents: [], pasted: [] })
                composer.submit()
              }
              toast.show({ variant: "info", title: "/peek fix dispatched", message: plan.message })
              return
            }
            const targetUrl = mod.resolvePeekUrlFromLive(trimmed && sub !== "status" ? trimmed : undefined)
            if (sub === "status" || (!targetUrl && !trimmed)) {
              const st = mgr.getState()
              toast.show({
                variant: "info",
                title: st.active ? `/peek active (${st.url})` : "/peek idle",
                message: st.active
                  ? `Browser: ${st.browser?.name ?? "?"} · Events: ${st.eventCount} · Errors: ${st.errorCount} · LiveSync: ${st.liveSync ? "ON" : "OFF"}`
                  : "Pass a URL (`/peek http://localhost:3000`) or start `/live` first.",
                duration: 7000,
              })
              return
            }
            if (!targetUrl) {
              toast.show({ variant: "warning", title: "Usage: /peek <url>", message: "Provide a URL or start `/live` to auto-detect." })
              return
            }
            toast.show({ variant: "info", title: "/peek connecting...", message: `Launching headless browser for ${targetUrl}` })
            const res = await mgr.start(targetUrl, dir)
            toast.show({ variant: res.ok ? "success" : "warning", title: res.ok ? "/peek connected" : "/peek unavailable", message: res.message, duration: 8000 })
          })
        },
      },
      {
        name: "mitsu.attach",
        title: "Attach local image or clear attachments (/attach <path|clear>)",
        slash: { name: "attach", arguments: true as const },
        category: "Prompt",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const arg = (input ?? "").trim()
          if (arg.toLowerCase() === "clear") {
            const composer = promptRef.current
            if (composer) composer.set({ text: composer.current.text, files: [], agents: composer.current.agents, pasted: composer.current.pasted })
            toast.show({ variant: "info", title: "Attachments cleared", message: "Removed staged image attachments from prompt." })
            return
          }
          void import("@mitsucode/core/mitsu/clipboard-attach").then((mod) => {
            const composer = promptRef.current
            const existingFiles = composer?.current.files ?? []
            const existingCount = existingFiles.length
            const res = mod.attachImageFromPath(arg, { workspaceRoot: dir, existingCount })
            if (!res.ok) {
              toast.show({ variant: "warning", title: "/attach failed", message: res.error })
              return
            }
            if (composer) {
              composer.set({
                text: composer.current.text,
                files: [
                  ...existingFiles,
                  { uri: res.attachment.dataUri, name: res.attachment.chipLabel, path: res.attachment.path },
                ],
                agents: composer.current.agents,
                pasted: composer.current.pasted,
              })
            }
            const cur = local.model.current()
            const activeLoc = location.ref ?? data.location.default()
            const modelInfo = cur && activeLoc ? data.location.model.list(activeLoc)?.find((m) => m.providerID === cur.providerID && m.id === cur.modelID) : undefined
            const vis = mod.checkVisionSupport(modelInfo)
            toast.show({
              variant: vis.supported ? "success" : "warning",
              title: vis.supported ? "Image attached" : "Attached (non-vision model)",
              message: vis.supported ? res.attachment.chipLabel : `${res.attachment.chipLabel} — ${vis.warning}`,
              duration: 7000,
            })
          })
        },
      },
      {
        name: "mitsu.ci_fix",
        title: "Fetch failed GitHub Actions logs & repair locally (/ci-fix [run-id|--branch <name>])",
        slash: { name: "ci-fix", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          toast.show({ variant: "info", title: "/ci-fix", message: "Fetching failed GitHub Actions run logs..." })
          void import("@mitsucode/core/mitsu/ci-pr").then((mod) => {
            const res = mod.prepareCiFix(dir, input ?? "")
            if (!res.ok || !res.prompt) {
              toast.show({ variant: "warning", title: "/ci-fix", message: res.message, duration: 8000 })
              return
            }
            const composer = promptRef.current
            if (composer) {
              composer.set({ text: res.prompt, files: [], agents: [], pasted: [] })
              composer.submit()
            }
            toast.show({ variant: "success", title: "/ci-fix dispatched", message: res.message, duration: 6000 })
          })
        },
      },
      {
        name: "mitsu.pr",
        title: "Generate & create security-checked GitHub PR (/pr [title] [--draft] [--base <branch>])",
        slash: { name: "pr", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          void import("@mitsucode/core/mitsu/ci-pr").then((mod) => {
            const prep = mod.preparePullRequest(dir, input ?? "")
            if (!prep.ok) {
              toast.show({
                variant: prep.blockedBySecrets ? "error" : "warning",
                title: prep.blockedBySecrets ? "GUARD blocked /pr" : "/pr",
                message: prep.message,
                duration: 10000,
              })
              return
            }
            if (!prep.canCreateWithGh) {
              toast.show({ variant: "info", title: "/pr Markdown generated", message: prep.message.slice(0, 600), duration: 10000 })
              return
            }
            const created = mod.createPullRequestWithGh(dir, {
              title: prep.title!,
              body: prep.body!,
              baseBranch: prep.baseBranch,
              draft: (input ?? "").includes("--draft"),
            })
            toast.show({
              variant: created.ok ? "success" : "warning",
              title: created.ok ? "Pull Request created" : "/pr failed",
              message: created.message,
              duration: 9000,
            })
          })
        },
      },
      {
        name: "mitsu.memory",
        title: "Compact project memory <= 300 tokens (/memory [show|add|remove|auto on|off|prune|clear])",
        slash: { name: "memory", arguments: true as const },
        category: "System",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          void import("@mitsucode/core/mitsu/memory").then((mod) => {
            const res = mod.executeMemoryCommand(dir, input)
            toast.show({ variant: res.variant, title: res.title, message: res.message, duration: 8000 })
          })
        },
      },
      {
        name: "mitsu.proxy",
        title: "Local HTTP/HTTPS terminal proxy (/proxy [start|stop|status|list|show|replay|send|ca|clear])",
        slash: { name: "proxy", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens = (input ?? "").trim().split(/\s+/).filter(Boolean)
          const sub = (tokens[0] ?? "status").toLowerCase()
          void import("@mitsucode/core/mitsu/proxy").then(async (mod) => {
            const mgr = mod.getProxyManager()
            if (sub === "start") {
              const mitm = tokens.includes("--mitm")
              const portArg = tokens.slice(1).find((t) => /^\d+$/.test(t))
              const res = await mgr.start({ port: portArg ? Number(portArg) : 8080, mitm, workspaceRoot: dir })
              toast.show({ variant: res.ok ? "success" : "error", title: "/proxy start", message: res.message, duration: 8000 })
              return
            }
            if (sub === "stop") {
              await mgr.stop()
              toast.show({ variant: "warning", title: "/proxy stopped", message: "Proxy server and sockets closed." })
              return
            }
            if (sub === "clear") {
              mgr.clear()
              toast.show({ variant: "info", title: "/proxy cleared", message: "Traffic log cleared." })
              return
            }
            if (sub === "ca") {
              const ca = mod.ensureProxyCa()
              toast.show({ variant: ca.ok ? "info" : "warning", title: "/proxy CA", message: ca.message, duration: 9000 })
              return
            }
            if (sub === "list") {
              const items = mgr.list(tokens.slice(1).join(" "))
              toast.show({ variant: "info", title: `/proxy list (${items.length})`, message: mod.formatProxyList(items), duration: 9000 })
              return
            }
            if (sub === "show") {
              const id = Number(tokens[1])
              const ex = mgr.get(id)
              toast.show({
                variant: ex ? "info" : "warning",
                title: ex ? `Exchange #${ex.id}` : "/proxy show",
                message: ex ? `${ex.method} ${ex.url} -> ${ex.status} (${ex.responseSize}B)\n${ex.responseBody.slice(0, 400)}` : `Exchange #${tokens[1] ?? "?"} not found.`,
                duration: 9000,
              })
              return
            }
            if (sub === "replay") {
              const id = Number(tokens[1])
              const headers: Record<string, string> = {}
              let method: string | undefined
              let body: string | undefined
              for (let i = 2; i < tokens.length; i++) {
                if (tokens[i] === "-X" && tokens[i + 1]) method = tokens[++i]
                else if (tokens[i] === "-H" && tokens[i + 1]) {
                  const h = tokens[++i]!.replace(/^["']|["']$/g, "")
                  const idx = h.indexOf(":")
                  if (idx > 0) headers[h.slice(0, idx).trim()] = h.slice(idx + 1).trim()
                } else if (tokens[i] === "-d" && tokens[i + 1]) body = tokens[++i]
              }
              const res = await mgr.replay(id, { method, headers, body, workspaceRoot: dir })
              toast.show({ variant: res.ok ? "success" : "warning", title: "/proxy replay", message: res.message, duration: 9000 })
              return
            }
            if (sub === "send") {
              const id = Number(tokens[1])
              const target = tokens[2] === "exploit-dev" ? "exploit-dev" : "sec-audit"
              const snap = mgr.buildSubagentSnapshot(id, target)
              if (snap.ok && snap.prompt && promptRef.current) {
                promptRef.current.set({ text: snap.prompt, files: [], agents: [], pasted: [] })
                promptRef.current.submit()
              }
              toast.show({ variant: snap.ok ? "info" : "warning", title: "/proxy send", message: snap.message })
              return
            }
            const st = mgr.getStatus()
            toast.show({
              variant: "info",
              title: st.running ? `/proxy running (127.0.0.1:${st.port})` : "/proxy stopped",
              message: st.running ? `Exchanges: ${st.exchangeCount} · MITM: ${st.mitm ? "ON" : "OFF"}` : "Start with `/proxy start [port] [--mitm]`.",
            })
          })
        },
      },
      {
        name: "mitsu.fuzz",
        title: "0-token async web fuzzer (/fuzz <url> [-w builtin:common|api|files|params|headers|<file>])",
        slash: { name: "fuzz", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          void import("@mitsucode/core/mitsu/fuzz").then(async (mod) => {
            const parsed = mod.parseFuzzCommandArgs(input ?? "")
            if ("error" in parsed) {
              toast.show({ variant: "warning", title: "/fuzz", message: parsed.error, duration: 8000 })
              return
            }
            toast.show({ variant: "info", title: "/fuzz running...", message: `Target: ${parsed.url} (${parsed.wordlist ?? "builtin:common"})` })
            const res = await mod.runFuzzer({ ...parsed, workspaceRoot: dir })
            toast.show({
              variant: res.ok ? (res.hits.length > 0 ? "success" : "info") : "warning",
              title: res.ok ? `/fuzz done (${res.hits.length} hits)` : "/fuzz blocked",
              message: mod.formatFuzzReport(res).slice(0, 700),
              duration: 10000,
            })
          })
        },
      },
      {
        name: "mitsu.rev",
        title: "0-token binary triage ELF/PE/Mach-O (/rev <file> [--strings|--sections|--imports|--disasm <sym>|--json])",
        slash: { name: "rev", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens = (input ?? "").trim().split(/\s+/).filter(Boolean)
          if (tokens.length === 0) {
            toast.show({ variant: "warning", title: "Usage: /rev <file>", message: "Example: /rev ./bin/app --strings --imports" })
            return
          }
          void import("@mitsucode/core/mitsu/rev").then((mod) => {
            const fileArg = tokens.find((t) => !t.startsWith("-"))
            if (!fileArg) {
              toast.show({ variant: "warning", title: "/rev", message: "Provide a binary file path." })
              return
            }
            const disasmIdx = tokens.indexOf("--disasm")
            if (disasmIdx >= 0 && tokens[disasmIdx + 1]) {
              const dis = mod.disassembleSymbol(fileArg, tokens[disasmIdx + 1]!)
              toast.show({ variant: dis.ok ? "info" : "warning", title: `/rev --disasm ${tokens[disasmIdx + 1]}`, message: dis.output.slice(0, 700), duration: 10000 })
              return
            }
            try {
              const report = mod.analyzeBinaryFile(fileArg, { workspaceRoot: dir })
              const out = tokens.includes("--json")
                ? JSON.stringify(report, null, 2).slice(0, 700)
                : mod.formatRevReport(report, {
                    strings: tokens.includes("--strings"),
                    sections: !tokens.includes("--no-sections"),
                    imports: tokens.includes("--imports"),
                  })
              toast.show({ variant: "info", title: `/rev ${report.format} (${report.arch})`, message: out.slice(0, 800), duration: 10000 })
            } catch (err) {
              toast.show({ variant: "error", title: "/rev failed", message: err instanceof Error ? err.message : String(err) })
            }
          })
        },
      },
      {
        name: "mitsu.update",
        title: "Check or install MitsuCode v1.0.0 release updates (/update [check])",
        slash: { name: "update", arguments: true as const },
        category: "System",
        run: (input?: string) => {
          const checkOnly = (input ?? "").trim().toLowerCase() === "check" || (input ?? "").trim() === ""
          toast.show({ variant: "info", title: "/update", message: "Checking GitHub Releases..." })
          void import("@mitsucode/core/mitsu/updater").then(async (mod) => {
            const res = await mod.runMitsuSelfUpdate({ checkOnly })
            toast.show({ variant: res.ok ? "info" : "warning", title: "/update", message: res.message, duration: 8000 })
          })
        },
      },
      {
        name: "mitsu.lazy_mcp",
        title: "Lazy TPM-safe MCP servers (/mcp [list|add|remove|connect|disconnect|tools|call])",
        slash: { name: "mcp", arguments: true as const },
        category: "System",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens: string[] = (input ?? "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
          const unq = (s: string) => s.replace(/^["']|["']$/g, "")
          const sub = (tokens[0] ?? "list").toLowerCase()
          void import("@mitsucode/core/mitsu/lazy-mcp").then(async (mod) => {
            const mgr = mod.getLazyMcpManager()
            mgr.syncFromDisk(dir)
            if (sub === "list") {
              const list = mgr.listServers()
              const msg = list.length === 0
                ? "No MCP servers configured. Add with `/mcp add <name> --stdio \"<cmd>\"` or `--url \"<http>\"`."
                : list.map((s) => `${s.name} [${s.transport}] ${s.state} (${s.toolCount} tools)`).join("\n")
              toast.show({ variant: "info", title: `/mcp servers (${list.length})`, message: msg, duration: 8000 })
              return
            }
            if (sub === "add" && tokens[1]) {
              const name = unq(tokens[1])
              const stdioIdx = tokens.indexOf("--stdio")
              const urlIdx = tokens.indexOf("--url")
              if (stdioIdx >= 0 && tokens[stdioIdx + 1]) {
                const parts = unq(tokens[stdioIdx + 1]!).split(/\s+/).filter(Boolean)
                const cfg = { type: "stdio" as const, command: parts[0]!, args: parts.slice(1) }
                mod.saveMcpServerConfig(name, cfg, { workspaceRoot: dir })
                mgr.registerInMemory(name, cfg)
                toast.show({ variant: "success", title: `/mcp added ${name}`, message: `Saved stdio server: ${parts.join(" ")}` })
                return
              }
              if (urlIdx >= 0 && tokens[urlIdx + 1]) {
                const cfg = { type: "http" as const, url: unq(tokens[urlIdx + 1]!) }
                mod.saveMcpServerConfig(name, cfg, { workspaceRoot: dir })
                mgr.registerInMemory(name, cfg)
                toast.show({ variant: "success", title: `/mcp added ${name}`, message: `Saved HTTP server: ${cfg.url}` })
                return
              }
              toast.show({ variant: "warning", title: "Usage: /mcp add <name>", message: "Pass --stdio \"<cmd args>\" or --url \"<http...>\"" })
              return
            }
            if (sub === "remove" && tokens[1]) {
              const name = unq(tokens[1])
              mgr.disconnect(name)
              const removed = mod.removeMcpServerConfig(name, { workspaceRoot: dir })
              toast.show({ variant: removed ? "success" : "warning", title: `/mcp remove ${name}`, message: removed ? "Removed server." : "Server not found." })
              return
            }
            if (sub === "connect" && tokens[1]) {
              const res = await mgr.connect(unq(tokens[1]))
              toast.show({ variant: res.ok ? "success" : "error", title: `/mcp connect`, message: res.message, duration: 8000 })
              return
            }
            if (sub === "disconnect" && tokens[1]) {
              const ok = mgr.disconnect(unq(tokens[1]))
              toast.show({ variant: ok ? "warning" : "info", title: `/mcp disconnect`, message: ok ? `Disconnected ${unq(tokens[1])}.` : "Server not found." })
              return
            }
            if (sub === "tools") {
              const tools = mgr.listTools(tokens[1] ? unq(tokens[1]) : undefined)
              toast.show({
                variant: "info",
                title: `/mcp tools (${tools.length})`,
                message: tools.length > 0 ? tools.slice(0, 20).map((t) => `${t.server}.${t.tool.name}: ${t.tool.description ?? ""}`).join("\n") : "No connected MCP tools.",
                duration: 9000,
              })
              return
            }
            if (sub === "call" && tokens[1] && tokens[2]) {
              const argsRaw = tokens.slice(3).join(" ")
              const parsedArgs = argsRaw ? (JSON.parse(argsRaw) as Record<string, unknown>) : {}
              const res = await mgr.callTool(unq(tokens[1]), unq(tokens[2]), parsedArgs)
              toast.show({ variant: res.ok ? "success" : "warning", title: `/mcp call`, message: res.message.slice(0, 700), duration: 9000 })
              return
            }
            toast.show({ variant: "warning", title: "Usage: /mcp", message: "list | add <name> --stdio|--url | remove <name> | connect <name> | disconnect <name> | tools | call <srv> <tool> [json]" })
          })
        },
      },
      {
        name: "mitsu.undo",
        title: "Shadow snapshot rollback (/undo [N|file <path>|list|diff [id]|clear] [--force])",
        slash: { name: "undo", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens = (input ?? "").trim().split(/\s+/).filter(Boolean)
          const force = tokens.includes("--force") || tokens.includes("-f")
          const cleanTokens = tokens.filter((t) => t !== "--force" && t !== "-f")
          const sub = (cleanTokens[0] ?? "").toLowerCase()
          void import("@mitsucode/core/mitsu/undo").then((mod) => {
            if (sub === "list") {
              toast.show({ variant: "info", title: "/undo snapshots", message: mod.formatUndoList(dir), duration: 9000 })
              return
            }
            if (sub === "diff") {
              toast.show({
                variant: "info",
                title: "/undo diff",
                message: mod.diffUndoCheckpoint(dir, cleanTokens[1]).slice(0, 900),
                duration: 10000,
              })
              return
            }
            if (sub === "clear") {
              toast.show({ variant: "warning", title: "/undo cleared", message: mod.clearUndoSnapshots(dir) })
              return
            }
            if (sub === "file" && cleanTokens[1]) {
              const res = mod.undoSingleFile(dir, cleanTokens[1], { force })
              toast.show({ variant: res.ok ? "success" : "warning", title: "/undo file", message: res.message, duration: 8000 })
              return
            }
            const count = /^\d+$/.test(sub) ? Number(sub) : 1
            const res = mod.undoLast(dir, count, { force })
            toast.show({ variant: res.ok ? "success" : "warning", title: "/undo", message: res.message, duration: 8000 })
          })
        },
      },
      {
        name: "mitsu.redo",
        title: "Re-apply last undone shadow snapshot (/redo [--force])",
        slash: { name: "redo", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const force = (input ?? "").includes("--force") || (input ?? "").includes("-f")
          void import("@mitsucode/core/mitsu/undo").then((mod) => {
            const res = mod.redoLast(dir, { force })
            toast.show({ variant: res.ok ? "success" : "warning", title: "/redo", message: res.message, duration: 7000 })
          })
        },
      },
      {
        name: "mitsu.spec",
        title: "Architectural plan before code (/spec [<task>|show|edit <note>|approve|run [N|--swarm]|reset])",
        slash: { name: "spec", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [rawSub = "show", ...rest] = trimmed.split(/\s+/)
          const sub = rawSub.toLowerCase()
          const arg = rest.join(" ").trim()
          void import("@mitsucode/core/mitsu/spec").then((mod) => {
            if (!trimmed || sub === "show") {
              toast.show({ variant: "info", title: "/spec", message: mod.formatSpecSummary(mod.loadSpec(dir)), duration: 9000 })
              return
            }
            if (sub === "approve") {
              mod.setSpecPlanningLock(false, dir)
              const spec = mod.approveSpec(dir)
              toast.show({
                variant: spec ? "success" : "warning",
                title: "/spec approve",
                message: spec ? `Approved "${spec.title}". Run \`/spec run\` to execute step by step.` : "No .mitsu/spec.md found.",
              })
              return
            }
            if (sub === "reset") {
              mod.setSpecPlanningLock(false, dir)
              toast.show({ variant: "warning", title: "/spec reset", message: mod.resetSpec(dir) })
              return
            }
            if (sub === "edit") {
              const spec = mod.loadSpec(dir)
              if (!spec) {
                toast.show({ variant: "warning", title: "/spec edit", message: "No active .mitsu/spec.md found." })
                return
              }
              mod.setSpecPlanningLock(true, dir)
              const editPrompt = `[SPEC EDIT — READ-ONLY PLAN UPDATE]\nUpdate \`.mitsu/spec.md\` based on user feedback: ${arg}\n\nCurrent spec:\n${mod.renderSpecMarkdown(spec)}`
              if (promptRef.current) {
                promptRef.current.set({ text: editPrompt, files: [], agents: [], pasted: [] })
                promptRef.current.submit()
              }
              toast.show({ variant: "info", title: "/spec edit", message: "Updating specification..." })
              return
            }
            if (sub === "run") {
              mod.setSpecPlanningLock(false, dir)
              const spec = mod.loadSpec(dir)
              if (!spec) {
                toast.show({ variant: "warning", title: "/spec run", message: "No active .mitsu/spec.md found." })
                return
              }
              if (arg.includes("--swarm") && mod.arePendingStepsIndependent(spec)) {
                toast.show({
                  variant: "info",
                  title: "/spec run --swarm",
                  message: "Independent steps detected — dispatch parallel worktrees with `/swarm split`.",
                  duration: 7000,
                })
                return
              }
              const stepNum = /^\d+$/.test(arg) ? Number(arg) : undefined
              const targetStep = stepNum
                ? spec.steps.find((s) => s.index === stepNum)
                : spec.steps.find((s) => !s.done)
              if (!targetStep) {
                toast.show({ variant: "success", title: "/spec run", message: "All steps in .mitsu/spec.md are already completed!" })
                return
              }
              const execPrompt = mod.buildSpecStepExecutionPrompt(spec, targetStep)
              if (promptRef.current) {
                promptRef.current.set({ text: execPrompt, files: [], agents: [], pasted: [] })
                promptRef.current.submit()
              }
              toast.show({ variant: "info", title: `/spec run #${targetStep.index}`, message: targetStep.description })
              return
            }
            // Default: /spec <task description> -> strict read-only planning
            mod.createDraftSpecTemplate(dir, trimmed)
            mod.setSpecPlanningLock(true, dir)
            const planPrompt = mod.buildSpecPlanningPrompt(dir, trimmed)
            if (promptRef.current) {
              promptRef.current.set({ text: planPrompt, files: [], agents: [], pasted: [] })
              promptRef.current.submit()
            }
            toast.show({
              variant: "info",
              title: "/spec planning (read-only)",
              message: "Generating .mitsu/spec.md without modifying code. Approve with `/spec approve`.",
              duration: 7000,
            })
          })
        },
      },
      {
        name: "mitsu.watch_comments",
        title: "Watch @mitsu: comment triggers (/watch-comments [start [dir]|stop|status|scan|dry-run])",
        slash: { name: "watch-comments", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const [rawSub = "status", ...rest] = (input ?? "").trim().split(/\s+/).filter(Boolean)
          const sub = rawSub.toLowerCase()
          const targetDir = rest.join(" ").trim() || dir
          void import("@mitsucode/core/mitsu/watch-comments").then((mod) => {
            const mgr = mod.getWatchCommentsManager()
            if (sub === "scan" || sub === "dry-run") {
              const found = mod.scanDirectoryForTriggers(targetDir)
              toast.show({
                variant: "info",
                title: `/watch-comments ${sub} (${found.length})`,
                message: mod.formatTriggersScan(found).slice(0, 800),
                duration: 9000,
              })
              return
            }
            if (sub === "start") {
              const res = mgr.start(targetDir, {
                onTrigger: (trigger, prompt) => {
                  if (promptRef.current) {
                    promptRef.current.set({ text: prompt, files: [], agents: [], pasted: [] })
                    promptRef.current.submit()
                  }
                  toast.show({
                    variant: "info",
                    title: `[watch-comments] ${trigger.relativePath}:${trigger.startLine}`,
                    message: trigger.instruction.slice(0, 140),
                    duration: 6000,
                  })
                },
              })
              toast.show({ variant: res.ok ? "success" : "warning", title: "/watch-comments start", message: res.message })
              return
            }
            if (sub === "stop") {
              mgr.stop()
              toast.show({ variant: "warning", title: "/watch-comments stopped", message: "Comment watcher closed cleanly." })
              return
            }
            const st = mgr.getStatus()
            toast.show({
              variant: "info",
              title: st.running ? "/watch-comments RUNNING" : "/watch-comments STOPPED",
              message: st.running
                ? `Dir: ${st.directory} · Processed: ${st.processedCount}${st.lastPatched ? `\n${st.lastPatched}` : ""}`
                : "Start with `/watch-comments start` or inspect with `/watch-comments scan`.",
            })
          })
        },
      },
      {
        name: "mitsu.db",
        title: "0-token DB inspector with Read-Only GUARD (/db [connect|status|tables|schema|sample|query|explain|disconnect])",
        slash: { name: "db", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const raw = (input ?? "").trim()
          const allowWrite = raw.includes("--allow-write")
          const rawMode = raw.includes("--raw")
          const cleaned = raw.replace(/--allow-write|--raw/g, "").trim()
          const [rawSub = "status", ...rest] = cleaned.split(/\s+/).filter(Boolean)
          const sub = rawSub.toLowerCase()
          const arg = rest.join(" ").trim().replace(/^["']|["']$/g, "")
          void import("@mitsucode/core/mitsu/db").then((mod) => {
            const mgr = mod.getDbInspector()
            if (sub === "connect") {
              const res = mgr.connect(arg || undefined, dir)
              toast.show({ variant: res.ok ? "success" : "warning", title: "/db connect", message: res.message, duration: 8000 })
              return
            }
            if (sub === "disconnect") {
              mgr.disconnect()
              toast.show({ variant: "warning", title: "/db disconnected", message: "Database connection closed." })
              return
            }
            if (sub === "tables") {
              const res = mgr.listTables()
              toast.show({ variant: res.ok ? "info" : "warning", title: "/db tables", message: res.message.slice(0, 800), duration: 9000 })
              return
            }
            if (sub === "schema") {
              const res = mgr.inspectSchema(arg || undefined)
              toast.show({
                variant: res.ok ? "info" : "warning",
                title: `/db schema (${res.estimatedTokens} tokens)`,
                message: res.schema.slice(0, 800),
                duration: 10000,
              })
              return
            }
            if (sub === "sample" && rest[0]) {
              const lim = rest[1] && /^\d+$/.test(rest[1]) ? Number(rest[1]) : 10
              const res = mgr.sampleTable(rest[0], lim, rawMode)
              toast.show({
                variant: res.ok ? "info" : "warning",
                title: `/db sample ${rest[0]}`,
                message: (res.ok ? res.formatted : res.message).slice(0, 800),
                duration: 10000,
              })
              return
            }
            if (sub === "query" || sub === "explain") {
              const sql = sub === "explain" ? `EXPLAIN ${arg}` : arg
              const res = mgr.query(sql, { allowWrite, raw: rawMode })
              toast.show({
                variant: res.ok ? "info" : res.blockedByGuard ? "error" : "warning",
                title: res.blockedByGuard ? "GUARD blocked /db query" : `/db ${sub}`,
                message: (res.ok ? res.formatted : res.message).slice(0, 800),
                duration: 10000,
              })
              return
            }
            const st = mgr.getStatus()
            toast.show({
              variant: "info",
              title: st.connected ? `/db connected (${st.connection!.dialect})` : "/db idle",
              message: st.connected
                ? `Target: ${st.connection!.maskedTarget} [Read-Only GUARD]`
                : "Run `/db connect` (auto-reads .env) or `/db connect ./app.sqlite`.",
            })
          })
        },
      },
      {
        name: "mitsu.duel",
        title: "2-model battle in isolated git worktrees (/duel [<A> vs <B> \"<task>\"|status|diff [a|b]|pick <a|b>|clean])",
        slash: { name: "duel", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const trimmed = (input ?? "").trim()
          const [rawSub = "status", ...rest] = trimmed.split(/\s+/).filter(Boolean)
          const sub = rawSub.toLowerCase()
          void import("@mitsucode/core/mitsu/duel").then((mod) => {
            if (sub === "clean") {
              const res = mod.cleanupDuel(dir)
              toast.show({ variant: "warning", title: "/duel clean", message: res.message })
              return
            }
            if (sub === "pick" && (rest[0]?.toLowerCase() === "a" || rest[0]?.toLowerCase() === "b")) {
              const slot = rest[0].toLowerCase() as "a" | "b"
              const res = mod.pickDuelWinner(dir, slot)
              toast.show({ variant: res.ok ? "success" : "warning", title: `/duel pick ${slot}`, message: res.message, duration: 9000 })
              return
            }
            if (sub === "diff") {
              const duel = mod.getActiveDuel(dir)
              const slot = rest[0]?.toLowerCase() === "b" ? "b" : "a"
              toast.show({
                variant: duel ? "info" : "warning",
                title: `/duel diff ${slot}`,
                message: duel ? (duel.fighters[slot].diffText || "(no diff)").slice(0, 900) : "No active duel session.",
                duration: 10000,
              })
              return
            }
            if (sub === "status" || !trimmed) {
              const duel = mod.getActiveDuel(dir)
              toast.show({
                variant: "info",
                title: duel ? `/duel #${duel.id}` : "/duel idle",
                message: duel ? mod.formatDuelVerdictTable(duel) : "Usage: `/duel <modelA> vs <modelB> \"<task>\"`",
                duration: 9000,
              })
              return
            }
            const parsed = mod.parseDuelCommand(trimmed)
            if (!parsed) {
              toast.show({ variant: "warning", title: "Usage: /duel", message: "`/duel <modelA> vs <modelB> \"<task>\"`" })
              return
            }
            const cur = local.model.current()
            const activeLoc = location.ref ?? data.location.default()
            const avail = activeLoc ? (data.location.model.list(activeLoc) ?? []) : []
            const curKey = cur ? `${cur.providerID}/${cur.modelID}` : undefined
            const secondKey = avail
              .map((m) => `${m.providerID}/${m.id}`)
              .find((k) => k !== curKey)
            const modelA = parsed.modelA ?? curKey
            const modelB = parsed.modelB ?? secondKey
            if (!modelA || !modelB) {
              toast.show({
                variant: "warning",
                title: "/duel needs 2 models",
                message: "Specify two models: `/duel <provider/modelA> vs <provider/modelB> \"<task>\"`.",
              })
              return
            }
            toast.show({
              variant: "info",
              title: `/duel started (${modelA} vs ${modelB})`,
              message: `Running both models in parallel isolated git worktrees...`,
              duration: 7000,
            })
            void mod
              .runDuel({
                workspaceRoot: dir,
                modelA,
                modelB,
                task: parsed.task,
                executeFighter: mod.createCliDuelExecutor(),
              })
              .then((res) => {
                toast.show({
                  variant: res.ok ? "success" : "error",
                  title: res.ok ? `/duel complete` : `/duel failed`,
                  message: res.message.slice(0, 950),
                  duration: 12000,
                })
              })
          })
        },
      },
      {
        name: "mitsu.cloud",
        title: "0-token IaC & CI/CD audit (/cloud [path|--type docker|k8s|tf|gha|all|--severity low|medium|high|critical|--json])",
        slash: { name: "cloud", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens = (input ?? "").trim().split(/\s+/).filter(Boolean)
          let targetDir = dir
          let type: "docker" | "k8s" | "tf" | "gha" | "all" = "all"
          let minSeverity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL" | undefined
          const asJson = tokens.includes("--json")
          for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i]!
            if (t === "--type" && tokens[i + 1]) {
              const v = tokens[++i]!.toLowerCase()
              if (v === "docker" || v === "k8s" || v === "tf" || v === "gha" || v === "all") type = v
            } else if (t === "--severity" && tokens[i + 1]) {
              const v = tokens[++i]!.toUpperCase()
              if (v === "LOW" || v === "MEDIUM" || v === "HIGH" || v === "CRITICAL") minSeverity = v
            } else if (!t.startsWith("-")) {
              targetDir = path.isAbsolute(t) ? t : path.resolve(dir, t)
            }
          }
          void import("@mitsucode/core/mitsu/cloud")
            .then((mod) => {
              const report = mod.runCloudAudit(targetDir, { type, minSeverity, workspaceRoot: dir })
              toast.show({
                variant: report.countsBySeverity.CRITICAL > 0 ? "error" : report.findings.length > 0 ? "warning" : "success",
                title: `/cloud (${report.findings.length} findings)`,
                message: (asJson ? JSON.stringify(report, null, 2) : mod.formatCloudAuditReport(report)).slice(0, 900),
                duration: 10000,
              })
            })
            .catch((err) => {
              toast.show({ variant: "error", title: "/cloud failed", message: err instanceof Error ? err.message : String(err) })
            })
        },
      },
      {
        name: "mitsu.pcap",
        title: "0-token PCAP/PCAPNG traffic analyzer (/pcap <file> [--http|--dns|--tls|--creds|--beacons|--export-state|--filter <expr>|--json])",
        slash: { name: "pcap", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens: string[] = (input ?? "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
          const unq = (s: string) => s.replace(/^["']|["']$/g, "")
          let rawFileArg: string | undefined
          let filterExpr: string | undefined
          let maxPackets: number | undefined
          const sections: Array<"http" | "dns" | "tls" | "creds" | "beacons" | "hosts"> = []
          for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i]!
            if (t === "--filter" && tokens[i + 1]) filterExpr = unq(tokens[++i]!)
            else if (t === "--max-packets" && tokens[i + 1]) {
              const n = Number(unq(tokens[++i]!))
              if (Number.isFinite(n) && n > 0) maxPackets = Math.floor(n)
            } else if (t === "--http") sections.push("http")
            else if (t === "--dns") sections.push("dns")
            else if (t === "--tls") sections.push("tls")
            else if (t === "--creds") sections.push("creds")
            else if (t === "--beacons") sections.push("beacons")
            else if (t === "--hosts") sections.push("hosts")
            else if (!t.startsWith("-") && !rawFileArg) rawFileArg = unq(t)
          }
          if (!rawFileArg) {
            toast.show({ variant: "warning", title: "Usage: /pcap <file>", message: "Example: /pcap capture.pcap --export-state" })
            return
          }
          const resolvedPcap = path.isAbsolute(rawFileArg) ? rawFileArg : path.resolve(dir, rawFileArg)
          void import("@mitsucode/core/mitsu/pcap")
            .then((mod) => {
              if (filterExpr) {
                const res = mod.runTsharkFilter(resolvedPcap, filterExpr)
                toast.show({ variant: res.ok ? "info" : "warning", title: "/pcap --filter", message: res.output.slice(0, 900), duration: 10000 })
                return
              }
              const report = mod.analyzePcapFile(resolvedPcap, {
                maxPackets,
                exportState: tokens.includes("--export-state"),
                workspaceRoot: dir,
              })
              toast.show({
                variant: report.credentials.length > 0 || report.beacons.length > 0 ? "warning" : "info",
                title: `/pcap (${report.packetsParsed} pkts)`,
                message: (tokens.includes("--json") ? JSON.stringify(report, null, 2) : mod.formatPcapReport(report, sections)).slice(0, 900),
                duration: 10000,
              })
            })
            .catch((err) => {
              toast.show({ variant: "error", title: "/pcap failed", message: err instanceof Error ? err.message : String(err) })
            })
        },
      },
      {
        name: "mitsu.rule",
        title: "Nuclei / YARA / Sigma rules (/rule [generate <kind> <desc>|validate <file>|test <file> <target>|list])",
        slash: { name: "rule", arguments: true as const },
        category: "Security",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens: string[] = (input ?? "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
          const unq = (s: string) => s.replace(/^["']|["']$/g, "")
          const sub = (tokens[0] ?? "list").toLowerCase()
          const resolveFromDir = (p: string) => (path.isAbsolute(p) ? p : path.resolve(dir, p))
          void import("@mitsucode/core/mitsu/rule")
            .then(async (mod) => {
              if (sub === "list") {
                const list = mod.listSavedRules(dir)
                toast.show({
                  variant: "info",
                  title: `/rule list (${list.length})`,
                  message: list.length > 0 ? list.map((r) => `[${r.kind}] ${r.file}`).join("\n") : "No saved rules in .mitsu/rules/.",
                  duration: 8000,
                })
                return
              }
              if (sub === "validate" && tokens[1]) {
                const res = mod.validateRuleFile(resolveFromDir(unq(tokens[1])))
                toast.show({ variant: res.ok ? "success" : "error", title: "/rule validate", message: res.message, duration: 9000 })
                return
              }
              if (sub === "test" && tokens[1] && tokens[2]) {
                const negIdx = tokens.indexOf("--negative")
                const rawTarget = unq(tokens[2])
                const resolvedTarget = /^https?:\/\//i.test(rawTarget) ? rawTarget : resolveFromDir(rawTarget)
                const res = await mod.testRuleFile({
                  rulePath: resolveFromDir(unq(tokens[1])),
                  target: resolvedTarget,
                  negativeTarget: negIdx >= 0 && tokens[negIdx + 1] ? resolveFromDir(unq(tokens[negIdx + 1]!)) : undefined,
                  workspaceRoot: dir,
                })
                toast.show({
                  variant: res.blockedByScope ? "error" : res.ok ? (res.matched ? "success" : "info") : "warning",
                  title: "/rule test",
                  message: [res.message, ...res.details].join("\n").slice(0, 900),
                  duration: 9000,
                })
                return
              }
              if (sub === "generate" && tokens[1]) {
                const kind = unq(tokens[1]).toLowerCase() as "nuclei" | "yara" | "sigma"
                if (kind !== "nuclei" && kind !== "yara" && kind !== "sigma") {
                  toast.show({ variant: "warning", title: "/rule generate", message: "Kind must be nuclei, yara, or sigma." })
                  return
                }
                const findingIdx = tokens.indexOf("--from-finding")
                const revIdx = tokens.indexOf("--from-rev")
                const desc = tokens
                  .slice(2)
                  .filter((t, idx, arr) => !t.startsWith("--") && arr[idx - 1] !== "--from-finding" && arr[idx - 1] !== "--from-rev")
                  .map(unq)
                  .join(" ")
                const res = mod.generateRuleFile({
                  workspaceRoot: dir,
                  kind,
                  description: desc,
                  fromFindingId: findingIdx >= 0 && tokens[findingIdx + 1] ? unq(tokens[findingIdx + 1]!) : undefined,
                  fromRevFile: revIdx >= 0 && tokens[revIdx + 1] ? resolveFromDir(unq(tokens[revIdx + 1]!)) : undefined,
                })
                toast.show({ variant: "success", title: `/rule generated (${kind})`, message: res.message, duration: 9000 })
                return
              }
              toast.show({ variant: "warning", title: "Usage: /rule", message: "generate <nuclei|yara|sigma> <desc> | validate <file> | test <file> <target> | list" })
            })
            .catch((err) => {
              toast.show({ variant: "error", title: "/rule failed", message: err instanceof Error ? err.message : String(err) })
            })
        },
      },
      {
        name: "mitsu.voice",
        title: "Voice toggle & settings (alt+v or [ ◉ MIC ] · /voice [status|backend|autosend|lang|file|cancel])",
        bind: "alt+v",
        slash: { name: "voice", arguments: true as const },
        category: "Hyper-Dev",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens: string[] = (input ?? "").match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
          const unq = (s: string) => s.replace(/^["']|["']$/g, "")
          const sub = (tokens[0] ?? "").toLowerCase()
          void Promise.all([import("@mitsucode/core/mitsu/voice"), import("./component/voice-mic-button")])
            .then(async ([mod, uiMod]) => {
              if (sub === "status") {
                toast.show({ variant: "info", title: "/voice status", message: mod.formatVoiceStatus(), duration: 9000 })
                return
              }
              if (sub === "cancel") {
                await uiMod.cancelVoiceRecording(toast)
                return
              }
              if (sub === "backend" && tokens[1]) {
                const b = unq(tokens[1]).toLowerCase()
                if (b !== "auto" && b !== "local" && b !== "groq" && b !== "openai") {
                  toast.show({ variant: "warning", title: "/voice backend", message: "Expected: auto | local | groq | openai" })
                  return
                }
                const next = mod.saveVoiceConfig({ backend: b })
                toast.show({ variant: "success", title: "/voice backend", message: `Backend set to ${next.backend}.` })
                return
              }
              if (sub === "autosend" && tokens[1]) {
                const on = unq(tokens[1]).toLowerCase() === "on"
                mod.saveVoiceConfig({ autosend: on })
                toast.show({ variant: "success", title: "/voice autosend", message: `Autosend: ${on ? "ON" : "OFF"}` })
                return
              }
              if (sub === "lang" && tokens[1]) {
                const lang = unq(tokens[1]).toLowerCase()
                mod.saveVoiceConfig({ lang })
                toast.show({ variant: "success", title: "/voice lang", message: `Voice language set to ${lang}.` })
                return
              }
              if (sub === "file" && tokens[1]) {
                const rawPath = unq(tokens[1])
                const filePath = path.isAbsolute(rawPath) ? rawPath : path.resolve(dir, rawPath)
                toast.show({ variant: "info", title: "◌ Transcribing...", message: path.basename(filePath), duration: 4000 })
                const res = await mod.transcribeAudioFile(filePath, { deleteAfter: false })
                if (!res.ok) {
                  toast.show({ variant: "error", title: "/voice transcribe failed", message: res.error ?? "Unknown error", duration: 8000 })
                  return
                }
                if (res.silence || !res.text) {
                  toast.show({ variant: "info", title: "Voice", message: "Тишина — сообщение не отправлено." })
                  return
                }
                const cfg = mod.loadVoiceConfig()
                await uiMod.dispatchVoiceTranscriptToComposer({
                  text: res.text,
                  durationMs: res.durationMs,
                  autosend: cfg.autosend,
                  composer: promptRef.current,
                  toast,
                })
                return
              }

              // Toggle recording (synchronized with clickable [ ◉ MIC ] button)
              await uiMod.toggleVoiceRecording({
                getComposer: () => promptRef.current,
                toast,
              })
            })
            .catch((err) => {
              toast.show({ variant: "error", title: "/voice failed", message: err instanceof Error ? err.message : String(err) })
            })
        },
      },
      {
        name: "mitsu.cost",
        title: "Context X-Ray, token breakdown & session cost (/cost [session|breakdown|reset|budget <usd>])",
        slash: { name: "cost", arguments: true as const },
        category: "Context",
        run: (input?: string) => {
          const dir = location.ref?.directory ?? data.location.default()?.directory ?? process.cwd()
          const tokens = (input ?? "").trim().split(/\s+/).filter(Boolean)
          const sub = (tokens[0] ?? "breakdown").toLowerCase()
          void Promise.all([
            import("@mitsucode/core/mitsu/cost"),
            import("@mitsucode/core/mitsu/memory"),
            import("@mitsucode/core/mitsu/lazy-mcp"),
          ])
            .then(([costMod, memMod, mcpMod]) => {
              const tracker = costMod.getSessionCostTracker()
              if (sub === "reset") {
                tracker.reset()
                toast.show({ variant: "info", title: "/cost reset", message: "Session usage & cost counters cleared." })
                return
              }
              if (sub === "budget" && tokens[1]) {
                const usd = Number(tokens[1])
                if (!Number.isFinite(usd) || usd <= 0) {
                  toast.show({ variant: "warning", title: "/cost budget", message: "Provide a positive USD amount (e.g. /cost budget 2.50)." })
                  return
                }
                tracker.setBudget(usd)
                toast.show({ variant: "success", title: "/cost budget", message: `Soft session budget set to $${usd.toFixed(2)}.` })
                return
              }
              const mem = memMod.loadProjectMemory(dir)
              const mcp = mcpMod.getLazyMcpManager()
              mcp.syncFromDisk(dir)
              const mcpTokens = mcp.listServers().filter((s) => s.state === "connected").length * 120
              const breakdown = costMod.computeContextBreakdown({
                systemTokens: 180,
                toolsTokens: 240,
                activeToolCount: 8,
                lowTpmMode: true,
                savedByLowTpmTokens: 1_200,
                memoryTokens: mem.estimatedTokens,
                memoryMaxTokens: memMod.MAX_MEMORY_TOKENS,
                mcpTokens,
                historyMessages: [],
              })
              const summary = tracker.getSummary()
              toast.show({
                variant: summary.budgetExceeded ? "warning" : "info",
                title: "/cost — Context X-Ray",
                message: costMod.formatCostReport(breakdown, summary).slice(0, 950),
                duration: 11000,
              })
            })
            .catch((err) => {
              toast.show({ variant: "error", title: "/cost failed", message: err instanceof Error ? err.message : String(err) })
            })
        },
      },
      {
        name: "mitsu.katana",
        title: "Katana SDF backdrop (/katana [theme <crimson|oni|moonlight|sakura|ghost>|animated|static|reactive|intro on|off|dim <0-100>|off])",
        slash: { name: "katana", arguments: true as const },
        category: "Appearance",
        run: (input?: string) => {
          const res = executeKatanaCommand(input, {
            width: dimensions().width,
            height: dimensions().height,
          })
          toast.show({
            variant: res.variant,
            title: res.title,
            message: res.message,
            duration: 5000,
          })
        },
      },
      {
        name: "mitsu.bg",
        title: "Terminal backdrop (status | katana | off | persist on|off | dim | normal | bright)",
        slash: { name: "bg", arguments: true as const },
        category: "Appearance",
        run: (input?: string) => {
          const res = executeBackdropCommand(input, {
            width: dimensions().width,
            height: dimensions().height,
          })
          toast.show({
            variant: res.variant,
            title: res.title,
            message: res.message,
          })
        },
      },
      {
        name: "mitsu.bg.toggle",
        title: backdropEnabled() ? "Hide katana backdrop" : "Show katana backdrop",
        category: "Appearance",
        run: () => {
          const res = executeBackdropCommand("toggle", {
            width: dimensions().width,
            height: dimensions().height,
          })
          toast.show({
            variant: res.variant,
            title: res.title,
            message: res.message,
          })
          dialog.clear()
        },
      },
      {
        name: "help.show",
        title: "Help",
        slash: { name: "help" },
        run: () => {
          dialog.replace(() => <DialogHelp />)
        },
        category: "System",
      },
      {
        name: "docs.open",
        title: "Open docs",
        run: () => {
          openUrl("https://opencode.ai/docs").catch(() => {})
          dialog.clear()
        },
        category: "System",
      },
      {
        name: "app.exit",
        title: "Exit the app",
        slash: { name: "exit", aliases: ["quit", "q"] },
        run: () => exit(),
        category: "System",
      },
      {
        name: "app.debug",
        title: "Toggle debug panel",
        category: "System",
        palette: undefined,
        run: () => {
          renderer.toggleDebugOverlay()
          dialog.clear()
        },
      },
      {
        name: "app.console",
        title: "Toggle console",
        category: "System",
        run: () => {
          renderer.console.toggle()
          dialog.clear()
        },
      },
      {
        name: "terminal.suspend",
        title: "Suspend terminal",
        category: "System",
        palette: undefined,
        enabled: process.platform !== "win32",
        run: async () => {
          await renderer.suspend()
          process.once("SIGCONT", () => renderer.resume())
          process.kill(0, "SIGTSTP")
        },
      },
      {
        name: "terminal.title.toggle",
        title: terminalTitleEnabled() ? "Disable terminal title" : "Enable terminal title",
        category: "System",
        palette: undefined,
        run: () => {
          const next = !terminalTitleEnabled()
          if (!next) setTerminalTitle(renderer, "")
          void config
            .update((draft) => {
              draft.terminal = { ...draft.terminal, title: next }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.animations",
        title: (config.data.animations ?? true) ? "Disable animations" : "Enable animations",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.animations = !(config.data.animations ?? true)
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.file_context",
        title: (config.data.prompt?.editor ?? true) ? "Disable file context" : "Enable file context",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, editor: !(config.data.prompt?.editor ?? true) }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.diffwrap",
        title: (config.data.diffs?.wrap ?? "word") === "word" ? "Disable diff wrapping" : "Enable diff wrapping",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.diffs = {
                ...draft.diffs,
                wrap: (config.data.diffs?.wrap ?? "word") === "word" ? "none" : "word",
              }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
      {
        name: "app.toggle.paste_summary",
        title: pasteSummaryEnabled() ? "Disable paste summary" : "Enable paste summary",
        category: "System",
        palette: undefined,
        run: () => {
          void config
            .update((draft) => {
              draft.prompt = { ...draft.prompt, paste: pasteSummaryEnabled() ? "full" : "compact" }
            })
            .catch(toast.error)
          dialog.clear()
        },
      },
    ].map(
      ({ name, category, ...command }) =>
        ({
          id: name,
          group: category,
          bind: false,
          palette: true as const,
          ...command,
        }) satisfies KeymapCommand,
    ),
  )

  Keymap.createLayer(() => ({
    mode: "global",
    commands: appCommands(),
  }))

  Keymap.createLayer(() => ({
    bindings: appBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    bindings: ["terminal.suspend"],
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => !media.viewer(),
    bindings: appGlobalBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => sessionTabs.enabled() && !media.viewer(),
    bindings: sessionTabBindingCommands,
  }))

  Keymap.createLayer(() => ({
    mode: "global",
    enabled: () => !sessionTabs.enabled() && !media.viewer(),
    bindings: pinnedSessionBindingCommands,
  }))

  // A route change, however it comes, closes the viewer over the session it left.
  createEffect(
    on(
      () => (route.data.type === "session" ? route.data.sessionID : route.data.type),
      () => media.closeViewer(),
      { defer: true },
    ),
  )

  Keymap.createLayer(() => ({
    enabled: () => {
      const current = promptRef.current
      if (!current?.focused) return true
      return current.current.text === ""
    },
    bindings: ["app.exit"],
  }))

  event.on("tui.command.execute", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    keymap.dispatch(evt.data.command)
  })

  event.on("tui.toast.show", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    toast.show({
      title: evt.data.title,
      message: evt.data.message,
      variant: evt.data.variant,
      duration: evt.data.duration,
    })
  })

  event.on("tui.session.select", (evt, { directory }) => {
    if (directory !== (location.current?.directory ?? data.location.default().directory)) return
    route.navigate({
      type: "session",
      sessionID: evt.data.sessionID,
    })
  })

  event.on("session.moved", (evt) => {
    setOpenSessions((sessions) =>
      sessions.map((session) => (session.id !== evt.data.sessionID ? session : moveOpenSession(session, evt))),
    )
  })

  event.on("session.deleted", (evt) => {
    setOpenSessions((sessions) => sessions.filter((session) => session.id !== evt.data.sessionID))
    if (route.data.type === "session" && route.data.sessionID === evt.data.sessionID) {
      const title = active?.id === evt.data.sessionID ? active.title : undefined
      route.navigate({ type: "home" })
      toast.show({
        variant: "info",
        message: title ? `Session "${title}" was deleted` : "The current session was deleted",
      })
    }
  })

  // Suppress the full-screen overlay for transient startup and event-stream retry states.
  // Initial connection gets a longer grace period; retries surface more quickly.
  const [showReconnecting, setShowReconnecting] = createSignal(false)
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
    const status = client.connection.status()
    if (status === "connected") {
      setShowReconnecting(false)
      return
    }
    reconnectTimer = setTimeout(
      () => {
        reconnectTimer = undefined
        setShowReconnecting(true)
      },
      status === "reconnecting" ? 1000 : 5000,
    ).unref()
  })
  onCleanup(() => {
    if (reconnectTimer) clearTimeout(reconnectTimer)
  })

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      flexDirection="column"
      position="relative"
      backgroundColor={theme.background.base}
      onMouseDown={(evt) => {
        if (copyOnSelectEnabled()) return
        if (evt.button !== MouseButton.RIGHT) return

        if (!Selection.copy(renderer, toast, clipboard)) return
        evt.preventDefault()
        evt.stopPropagation()
      }}
      onMouseUp={(event) => {
        const url = clickedLink(renderer, event)
        if (url) return void openUrl(url).catch(toast.error)
        if (copyOnSelectEnabled()) Selection.copyOnSelectRelease(event, renderer, toast, clipboard)
      }}
    >
      <Show when={route.data.type === "home" || route.data.type === "session"}>
        <MitsuBackdrop
          view={route.data.type === "session" ? "session" : "home"}
          mode={backdropMode()}
          streaming={backdropStreaming()}
        />
      </Show>
      <box
        flexGrow={1}
        minHeight={0}
        flexDirection="row"
        position="relative"
        zIndex={1}
        onMouseDrag={tabsResize.onMouseDrag}
        onMouseDragEnd={tabsResize.onMouseDragEnd}
        onMouseUp={tabsResize.onMouseUp}
      >
        <Show when={verticalTabsVisible()}>
          <SessionTabs orientation="vertical" width={tabsResize.size()} />
        </Show>
        <box flexGrow={1} minWidth={0} flexDirection="column">
          <Show when={plugins.ready()}>
            <box flexGrow={1} minHeight={0} flexDirection="column">
              <Show when={tabsVisible() && !tabsVertical()}>
                <SessionTabs />
              </Show>
              <Switch>
                <Match when={route.data.type === "home"}>
                  <Home />
                </Match>
                <Match when={route.data.type === "session"}>
                  <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
                    {(sessionID) => (
                      <SessionFrame
                        sessionID={sessionID}
                        verticalTabsWidth={verticalTabsVisible() ? tabsResize.size() : 0}
                      />
                    )}
                  </Show>
                </Match>
                <Match when={route.data.type === "plugin"}>
                  <PluginRoute
                    fallback={(id, name) => (
                      <PluginRouteMissing id={id} name={name} onHome={() => route.navigate({ type: "home" })} />
                    )}
                  />
                </Match>
              </Switch>
            </box>
            <Slot path="app" />
          </Show>
        </box>
        <Show when={verticalTabsVisible()}>
          <PaneResizeHandle resize={tabsResize} left={tabsResize.size() - 1} />
        </Show>
      </box>
      <Show when={devtools() && !(route.data.type === "plugin" && route.data.id === "opencode.stats")}>
        <DevToolsBar />
      </Show>
      <Show when={!startup.skipInitialLoading}>
        <StartupLoading ready={plugins.ready} />
      </Show>
      <Show when={showReconnecting()}>
        <Reconnecting managed={client.restart !== undefined} />
      </Show>
      <MediaHost />
      <MigrationOverlay />
      <Toast />
    </box>
  )
}
