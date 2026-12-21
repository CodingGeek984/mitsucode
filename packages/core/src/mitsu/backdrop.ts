import fs from "fs"
import os from "os"
import path from "path"
import {
  renderKatanaBackdrop,
  resolveBackdropPalette,
  selectBackdropLayout,
  type BackdropIntensity,
  type BackdropLayout,
  type BackdropMode,
  type BackdropPalette,
  type BackdropSpan,
  type BackdropView,
} from "./backdrop-art"

export type {
  BackdropIntensity,
  BackdropLayout,
  BackdropMode,
  BackdropPalette,
  BackdropSpan,
  BackdropView,
} from "./backdrop-art"

export type BackdropTheme = "katana" | "none"
export type BackdropPersist = "always" | "home-only"

export interface BackdropConfig {
  readonly theme: BackdropTheme
  readonly persist: BackdropPersist
  readonly intensity: BackdropIntensity
}

export interface BackdropRenderedRow {
  readonly y: number
  readonly x: number
  readonly width: number
  readonly text: string
  readonly spans: readonly BackdropSpan[]
}

export interface BackdropFrame {
  readonly visible: boolean
  readonly layout: BackdropLayout
  readonly width: number
  readonly height: number
  readonly view: BackdropView
  readonly mode: BackdropMode
  readonly palette: BackdropPalette
  readonly rows: readonly BackdropRenderedRow[]
}

export interface BackdropCommandResult {
  readonly ok: boolean
  readonly variant: "info" | "success" | "warning"
  readonly title: string
  readonly message: string
  readonly config: BackdropConfig
}

export const DEFAULT_BACKDROP_CONFIG: BackdropConfig = {
  theme: "katana",
  persist: "always",
  intensity: "normal",
}

const listeners = new Set<(config: BackdropConfig) => void>()
const cache = new Map<string, BackdropConfig>()
const frameCache = new Map<string, BackdropFrame>()
const MAX_FRAME_CACHE_ENTRIES = 32

export function resolveBackdropConfigPath(configDir?: string): string {
  if (configDir) {
    return path.join(configDir, "backdrop.json")
  }
  const envDir = process.env.MITSUCODE_CONFIG_DIR?.trim()
  if (envDir) {
    return path.join(envDir, "backdrop.json")
  }
  const xdg = process.env.XDG_CONFIG_HOME?.trim()
  if (xdg) {
    return path.join(xdg, "mitsucode", "backdrop.json")
  }
  return path.join(os.homedir(), ".config", "mitsucode", "backdrop.json")
}

function normalizeBackdropConfig(raw: unknown): BackdropConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_BACKDROP_CONFIG }
  const obj = raw as Record<string, unknown>
  const theme: BackdropTheme = obj.theme === "none" ? "none" : "katana"
  const persist: BackdropPersist = obj.persist === "home-only" ? "home-only" : "always"
  const intensity: BackdropIntensity =
    obj.intensity === "subtle" || obj.intensity === "vivid" ? obj.intensity : "normal"
  return { theme, persist, intensity }
}

export function getBackdropConfig(configDir?: string): BackdropConfig {
  const filePath = resolveBackdropConfigPath(configDir)
  const cached = cache.get(filePath)
  if (cached) return cached

  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown
      const normalized = normalizeBackdropConfig(parsed)
      cache.set(filePath, normalized)
      return normalized
    }
  } catch {
    // Fall back to defaults on malformed or unreadable config file
  }

  const fallback = { ...DEFAULT_BACKDROP_CONFIG }
  cache.set(filePath, fallback)
  return fallback
}

export function setBackdropConfig(
  patch: Partial<BackdropConfig>,
  configDir?: string,
): BackdropConfig {
  const filePath = resolveBackdropConfigPath(configDir)
  const current = getBackdropConfig(configDir)
  const next = normalizeBackdropConfig({ ...current, ...patch })
  cache.set(filePath, next)

  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + "\n", "utf8")
  } catch {
    // Keep updated in-memory state even if filesystem is read-only
  }

  for (const listener of listeners) {
    try {
      listener(next)
    } catch {
      // Ignore subscriber errors
    }
  }

  return next
}

export function subscribeBackdropConfig(listener: (config: BackdropConfig) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetBackdropConfigCache(): void {
  cache.clear()
  frameCache.clear()
}

export function clearBackdropFrameCache(): void {
  frameCache.clear()
}

export function computeBackdropFrame(input: {
  readonly width: number
  readonly height: number
  readonly view: BackdropView
  readonly mode: BackdropMode
  readonly config?: BackdropConfig
}): BackdropFrame {
  const config = input.config ?? getBackdropConfig()
  const safeWidth = Number.isFinite(input.width) ? Math.max(0, Math.floor(input.width)) : 0
  const safeHeight = Number.isFinite(input.height) ? Math.max(0, Math.floor(input.height)) : 0
  const palette = resolveBackdropPalette(input.view, input.mode, config.intensity)

  if (config.theme === "none") {
    return {
      visible: false,
      layout: "none",
      width: safeWidth,
      height: safeHeight,
      view: input.view,
      mode: input.mode,
      palette,
      rows: [],
    }
  }

  if (input.view === "session" && config.persist === "home-only") {
    return {
      visible: false,
      layout: "none",
      width: safeWidth,
      height: safeHeight,
      view: input.view,
      mode: input.mode,
      palette,
      rows: [],
    }
  }

  const layout = selectBackdropLayout(safeWidth, safeHeight)
  if (layout === "none") {
    return {
      visible: false,
      layout: "none",
      width: safeWidth,
      height: safeHeight,
      view: input.view,
      mode: input.mode,
      palette,
      rows: [],
    }
  }

  // Frame geometry and colors are view-invariant: keyed solely by root terminal dimensions and intensity
  const frameKey = `${safeWidth}x${safeHeight}:${config.intensity}`
  const cachedFrame = frameCache.get(frameKey)
  if (cachedFrame) {
    return cachedFrame.view === input.view && cachedFrame.mode === input.mode
      ? cachedFrame
      : { ...cachedFrame, view: input.view, mode: input.mode }
  }

  const rows = renderKatanaBackdrop(safeWidth, safeHeight, palette)
  const frame: BackdropFrame = {
    visible: rows.length > 0,
    layout,
    width: safeWidth,
    height: safeHeight,
    view: input.view,
    mode: input.mode,
    palette,
    rows,
  }

  if (frameCache.size >= MAX_FRAME_CACHE_ENTRIES) {
    const oldest = frameCache.keys().next().value
    if (oldest !== undefined) frameCache.delete(oldest)
  }
  frameCache.set(frameKey, frame)

  return frame
}

export function executeBackdropCommand(
  input: string | undefined,
  options?: {
    readonly width?: number
    readonly height?: number
    readonly configDir?: string
  },
): BackdropCommandResult {
  const trimmed = (input ?? "").trim()
  const parts = trimmed ? trimmed.split(/\s+/).map((p) => p.toLowerCase()) : []
  const sub = parts[0] ?? "status"
  const arg = parts[1] ?? ""
  const configDir = options?.configDir

  if (sub === "status") {
    const cfg = getBackdropConfig(configDir)
    const dims =
      options?.width !== undefined && options?.height !== undefined
        ? `${options.width}×${options.height} (${selectBackdropLayout(options.width, options.height)})`
        : "unknown"
    return {
      ok: true,
      variant: "info",
      title: `Backdrop: ${cfg.theme}`,
      message: `Persist: ${cfg.persist} · Intensity: ${cfg.intensity} · Terminal: ${dims}`,
      config: cfg,
    }
  }

  if (sub === "katana" || sub === "on") {
    const cfg = setBackdropConfig({ theme: "katana" }, configDir)
    return {
      ok: true,
      variant: "success",
      title: "Backdrop: katana",
      message: `Katana backdrop enabled (persist: ${cfg.persist}, intensity: ${cfg.intensity}).`,
      config: cfg,
    }
  }

  if (sub === "off" || sub === "none") {
    const cfg = setBackdropConfig({ theme: "none" }, configDir)
    return {
      ok: true,
      variant: "info",
      title: "Backdrop: off",
      message: "Terminal backdrop disabled.",
      config: cfg,
    }
  }

  if (sub === "toggle") {
    const current = getBackdropConfig(configDir)
    const nextTheme: BackdropTheme = current.theme === "katana" ? "none" : "katana"
    const cfg = setBackdropConfig({ theme: nextTheme }, configDir)
    return {
      ok: true,
      variant: nextTheme === "katana" ? "success" : "info",
      title: `Backdrop: ${nextTheme === "katana" ? "katana" : "off"}`,
      message:
        nextTheme === "katana"
          ? `Katana backdrop enabled (persist: ${cfg.persist}, intensity: ${cfg.intensity}).`
          : "Terminal backdrop disabled.",
      config: cfg,
    }
  }

  if (sub === "persist") {
    if (arg === "on" || arg === "always") {
      const cfg = setBackdropConfig({ persist: "always" }, configDir)
      return {
        ok: true,
        variant: "success",
        title: "Backdrop persist: always",
        message: "Katana backdrop stays visible in active chat sessions with locked geometry and colors.",
        config: cfg,
      }
    }
    if (arg === "off" || arg === "home-only" || arg === "home") {
      const cfg = setBackdropConfig({ persist: "home-only" }, configDir)
      return {
        ok: true,
        variant: "info",
        title: "Backdrop persist: home-only",
        message: "Katana backdrop will only appear on the Home screen.",
        config: cfg,
      }
    }
    return {
      ok: false,
      variant: "warning",
      title: "Usage: /bg persist",
      message: "Expected: /bg persist on | off",
      config: getBackdropConfig(configDir),
    }
  }

  if (sub === "dim" || sub === "subtle") {
    const cfg = setBackdropConfig({ intensity: "subtle" }, configDir)
    return {
      ok: true,
      variant: "success",
      title: "Backdrop intensity: subtle",
      message: "Lowered backdrop contrast for maximum text readability.",
      config: cfg,
    }
  }

  if (sub === "normal") {
    const cfg = setBackdropConfig({ intensity: "normal" }, configDir)
    return {
      ok: true,
      variant: "success",
      title: "Backdrop intensity: normal",
      message: "Restored balanced matte-engraving backdrop contrast.",
      config: cfg,
    }
  }

  if (sub === "bright" || sub === "vivid") {
    const cfg = setBackdropConfig({ intensity: "vivid" }, configDir)
    return {
      ok: true,
      variant: "success",
      title: "Backdrop intensity: vivid",
      message: "Increased backdrop visibility for darker or low-contrast terminals.",
      config: cfg,
    }
  }

  return {
    ok: false,
    variant: "warning",
    title: "Usage: /bg",
    message: "Expected: /bg status | katana | off | persist on|off | dim | normal | bright",
    config: getBackdropConfig(configDir),
  }
}
