import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  BACKDROP_ART,
  KATANA_THEME_NAMES,
  KATANA_THEMES,
  quantizeHexTo256,
  renderKatanaBackdrop,
  resolveBackdropPalette,
  selectBackdropLayout,
} from "../../src/mitsu/backdrop-art"
import {
  clearBackdropFrameCache,
  computeBackdropFrame,
  DEFAULT_BACKDROP_CONFIG,
  executeBackdropCommand,
  executeKatanaCommand,
  getBackdropConfig,
  resetBackdropConfigCache,
  resolveBackdropConfigPath,
  setBackdropConfig,
  subscribeKatanaEvents,
  triggerKatanaEvent,
} from "../../src/mitsu/backdrop"

function hexLuminance(hex: string): number {
  const clean = hex.slice(1)
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

describe("mitsu/backdrop-art (Subpixel SDF 3D-lit katana & 5 themes)", () => {
  test("selects full, medium, compact, and none layouts accurately", () => {
    expect(selectBackdropLayout(240, 65)).toBe("full")
    expect(selectBackdropLayout(140, 45)).toBe("full")
    expect(selectBackdropLayout(115, 30)).toBe("full")
    expect(selectBackdropLayout(80, 24)).toBe("medium")
    expect(selectBackdropLayout(44, 14)).toBe("compact")
    expect(selectBackdropLayout(43, 14)).toBe("none")
    expect(selectBackdropLayout(80, 13)).toBe("none")
    expect(selectBackdropLayout(0, 0)).toBe("none")
  })

  test("all art characters are strictly single-width monospace glyphs with matching masks", () => {
    for (const [name, spec] of Object.entries(BACKDROP_ART)) {
      expect(spec.lines.length).toBe(spec.height)
      expect(spec.mask.length).toBe(spec.height)
      for (let r = 0; r < spec.height; r++) {
        const lineChars = Array.from(spec.lines[r]!)
        const maskChars = Array.from(spec.mask[r]!)
        expect(lineChars.length).toBe(spec.width)
        expect(maskChars.length).toBe(spec.width)
        for (const ch of lineChars) {
          expect(Bun.stringWidth(ch)).toBe(1)
        }
        for (const m of maskChars) {
          expect([".", "s", "b", "e", "a", "f"]).toContain(m)
        }
      }
      expect(name.length).toBeGreaterThan(0)
    }
  })

  test("supports all 5 curated themes (crimson, oni, moonlight, sakura, ghost), dynamic dimming, reactive mode, and 256-color fallback", () => {
    expect(KATANA_THEME_NAMES).toEqual(["crimson", "oni", "moonlight", "sakura", "ghost"])

    const seenAccents = new Set<string>()
    for (const themeName of KATANA_THEME_NAMES) {
      const home = resolveBackdropPalette("home", "Vibe-Build", "normal", {
        colorMode: "crimson",
        katanaTheme: themeName,
        sessionDim: 38,
        colorDepth: "truecolor",
      })
      const session = resolveBackdropPalette("session", "Vibe-Build", "normal", {
        colorMode: "crimson",
        katanaTheme: themeName,
        sessionDim: 38,
        colorDepth: "truecolor",
      })
      expect(home.theme.name).toBe(themeName)
      expect(home.dimFactor).toBe(1)
      expect(session.dimFactor).toBeCloseTo(0.38, 2)
      expect(hexLuminance(session.edge)).toBeLessThan(hexLuminance(home.edge))
      expect(KATANA_THEMES[themeName].habaki).toMatch(/^#[0-9a-f]{6}$/)
      seenAccents.add(home.theme.tsubaBright)
    }
    // Every theme has its own distinct accent color
    expect(seenAccents.size).toBe(5)

    // Reactive mode adapts theme per agent
    expect(resolveBackdropPalette("home", "Vibe-Build", "normal", { colorMode: "reactive" }).theme.name).toBe("crimson")
    expect(resolveBackdropPalette("home", "Exploit-Dev", "normal", { colorMode: "reactive" }).theme.name).toBe("oni")
    expect(resolveBackdropPalette("home", "OPSEC", "normal", { colorMode: "reactive" }).theme.name).toBe("moonlight")
    expect(resolveBackdropPalette("home", "Critic", "normal", { colorMode: "reactive" }).theme.name).toBe("sakura")

    // 256-color quantization returns valid hex
    const fallback256 = resolveBackdropPalette("home", "Vibe-Build", "normal", { colorDepth: "256" })
    expect(fallback256.colorDepth).toBe("256")
    expect(quantizeHexTo256("#dc2626")).toMatch(/^#[0-9a-f]{6}$/)
  })

  test("renders SDF katana on 80x24, 140x45, and 240x65 with zero NaN, zero bounds overflow, and cache hits", () => {
    const sizes: Array<[number, number]> = [
      [80, 24],
      [140, 45],
      [240, 65],
      [44, 14],
      [43, 14],
    ]

    clearBackdropFrameCache()
    for (const [cols, rows] of sizes) {
      const frame = computeBackdropFrame({
        width: cols,
        height: rows,
        view: "home",
        mode: "Vibe-Build",
        config: { ...DEFAULT_BACKDROP_CONFIG, animation: "static" },
        colorDepth: "truecolor",
      })
      const cached = computeBackdropFrame({
        width: cols,
        height: rows,
        view: "home",
        mode: "Vibe-Build",
        config: { ...DEFAULT_BACKDROP_CONFIG, animation: "static" },
        colorDepth: "truecolor",
      })

      if (cols >= 44 && rows >= 14) {
        expect(frame.visible).toBe(true)
        // Static frame is served directly from cache (exact reference equality)
        expect(cached).toBe(frame)
      }

      expect(frame.rows.length).toBeLessThanOrEqual(rows)
      const seenY = new Set<number>()
      for (const row of frame.rows) {
        expect(Number.isNaN(row.y)).toBe(false)
        expect(Number.isNaN(row.x)).toBe(false)
        expect(row.y).toBeGreaterThanOrEqual(0)
        expect(row.y).toBeLessThan(rows)
        expect(seenY.has(row.y)).toBe(false)
        seenY.add(row.y)

        expect(row.x).toBeGreaterThanOrEqual(0)
        expect(row.width).toBeGreaterThan(0)
        expect(row.x + row.width).toBeLessThanOrEqual(cols)
        expect(Bun.stringWidth(row.text)).toBe(row.width)
        expect(row.spans.map((s) => s.text).join("")).toBe(row.text)
        for (const span of row.spans) {
          expect(span.color).toMatch(/^#[0-9a-f]{6}$/)
        }
      }
    }
  })

  test("renders iaijutsu intro progression, 3D blade glint, tsuba pulse, and stays under 5ms on 200x50", () => {
    const palette = resolveBackdropPalette("home", "Vibe-Build", "normal", { colorDepth: "truecolor" })

    // Iaijutsu intro progressively reveals more of the blade from 0.2 -> 0.8 -> full
    const introEarly = renderKatanaBackdrop(140, 40, palette, { introProgress: 0.2, showParticles: false })
    const introLate = renderKatanaBackdrop(140, 40, palette, { introProgress: 0.8, showParticles: false })
    const full = renderKatanaBackdrop(140, 40, palette, { showParticles: false })
    const countChars = (rows: typeof full) => rows.reduce((acc, r) => acc + r.text.replaceAll(" ", "").length, 0)
    expect(countChars(introEarly)).toBeLessThan(countChars(introLate))
    expect(countChars(introLate)).toBeLessThan(countChars(full))

    // 3D glint and tsuba pulse alter rendered colors cleanly
    const glint = renderKatanaBackdrop(140, 40, palette, { glintProgress: 0.5, showParticles: false })
    const pulse = renderKatanaBackdrop(140, 40, palette, { tsubaPulse: 0.9, showParticles: false })
    const sig = (rows: typeof full) => rows.flatMap((r) => r.spans.map((s) => s.color)).join(",")
    expect(sig(glint)).not.toBe(sig(full))
    expect(sig(pulse)).not.toBe(sig(full))

    // Warm up JSC/FTL JIT, then measure median single-frame render time on 200x50 (< 5ms budget)
    for (let w = 0; w < 20; w++) {
      renderKatanaBackdrop(200, 50, palette, { glintProgress: 0.4, particlePhase: 0.25 })
    }
    const runs: number[] = []
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now()
      renderKatanaBackdrop(200, 50, palette, { glintProgress: i / 15, particlePhase: i / 15 })
      runs.push(performance.now() - t0)
    }
    runs.sort((a, b) => a - b)
    const medianMs = runs[Math.floor(runs.length / 2)]!
    expect(medianMs).toBeLessThan(5)
  })
})

describe("mitsu/backdrop (/katana theme, intro, dim & events)", () => {
  test("persists /katana theme, intro, animated/static/reactive, dim, and off to disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-katana-v3-"))
    try {
      resetBackdropConfigCache()
      expect(getBackdropConfig(tmpDir)).toEqual(DEFAULT_BACKDROP_CONFIG)
      expect(DEFAULT_BACKDROP_CONFIG.sessionDim).toBe(38)
      expect(DEFAULT_BACKDROP_CONFIG.katanaTheme).toBe("crimson")
      expect(DEFAULT_BACKDROP_CONFIG.intro).toBe(true)

      for (const theme of KATANA_THEME_NAMES) {
        const res = executeKatanaCommand(`theme ${theme}`, { configDir: tmpDir })
        expect(res.ok).toBe(true)
        expect(res.config.katanaTheme).toBe(theme)
      }

      expect(executeKatanaCommand("theme invalid", { configDir: tmpDir }).ok).toBe(false)

      const introOff = executeKatanaCommand("intro off", { configDir: tmpDir })
      expect(introOff.ok).toBe(true)
      expect(introOff.config.intro).toBe(false)

      const introOn = executeKatanaCommand("intro on", { configDir: tmpDir })
      expect(introOn.ok).toBe(true)
      expect(introOn.config.intro).toBe(true)

      const dim = executeKatanaCommand("dim 42", { configDir: tmpDir })
      expect(dim.ok).toBe(true)
      expect(dim.config.sessionDim).toBe(42)
      expect(executeKatanaCommand("dim 150", { configDir: tmpDir }).ok).toBe(false)

      const react = executeKatanaCommand("reactive", { configDir: tmpDir })
      expect(react.ok).toBe(true)
      expect(react.config.colorMode).toBe("reactive")

      const stat = executeKatanaCommand("static", { configDir: tmpDir })
      expect(stat.ok).toBe(true)
      expect(stat.config.animation).toBe("static")

      const off = executeKatanaCommand("off", { configDir: tmpDir })
      expect(off.ok).toBe(true)
      expect(off.config.theme).toBe("none")

      // Verify reload from disk
      setBackdropConfig(
        { theme: "katana", katanaTheme: "moonlight", intro: false, animation: "static", sessionDim: 35 },
        tmpDir,
      )
      expect(fs.existsSync(resolveBackdropConfigPath(tmpDir))).toBe(true)
      resetBackdropConfigCache()
      const reloaded = getBackdropConfig(tmpDir)
      expect(reloaded.katanaTheme).toBe("moonlight")
      expect(reloaded.intro).toBe(false)
      expect(reloaded.animation).toBe("static")
      expect(reloaded.sessionDim).toBe(35)

      // Event bus notifies subscribers for glint & alert
      const events: string[] = []
      const unsub = subscribeKatanaEvents((kind) => events.push(kind))
      triggerKatanaEvent("glint")
      triggerKatanaEvent("alert")
      unsub()
      expect(events).toEqual(["glint", "alert"])
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("keeps /bg backward compatibility intact", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-bg-compat-"))
    try {
      resetBackdropConfigCache()
      expect(executeBackdropCommand("off", { configDir: tmpDir }).config.theme).toBe("none")
      expect(executeBackdropCommand("katana", { configDir: tmpDir }).config.theme).toBe("katana")
      expect(executeBackdropCommand("persist off", { configDir: tmpDir }).config.persist).toBe("home-only")
      expect(executeBackdropCommand("persist on", { configDir: tmpDir }).config.persist).toBe("always")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
