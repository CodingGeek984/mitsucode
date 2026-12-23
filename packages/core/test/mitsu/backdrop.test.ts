import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  BACKDROP_ART,
  KATANA_ACCENT_RAMPS,
  KATANA_STEEL_HD,
  quantizeHexTo256,
  resolveBackdropPalette,
  selectBackdropLayout,
} from "../../src/mitsu/backdrop-art"
import {
  computeBackdropFrame,
  DEFAULT_BACKDROP_CONFIG,
  executeBackdropCommand,
  executeKatanaCommand,
  getBackdropConfig,
  resetBackdropConfigCache,
  resolveBackdropConfigPath,
  setBackdropConfig,
} from "../../src/mitsu/backdrop"

function hexLuminance(hex: string): number {
  const clean = hex.slice(1)
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

describe("mitsu/backdrop-art (HD TrueColor katana)", () => {
  test("selects full, medium, compact, and none layouts accurately", () => {
    expect(selectBackdropLayout(220, 60)).toBe("full")
    expect(selectBackdropLayout(160, 45)).toBe("full")
    expect(selectBackdropLayout(120, 40)).toBe("full")
    expect(selectBackdropLayout(115, 30)).toBe("full")
    expect(selectBackdropLayout(100, 30)).toBe("medium")
    expect(selectBackdropLayout(80, 24)).toBe("medium")
    expect(selectBackdropLayout(78, 22)).toBe("medium")
    expect(selectBackdropLayout(60, 18)).toBe("compact")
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

  test("resolves HD TrueColor steel + 4-stop crimson palette, dynamic session dimming, reactive modes, and 256-color fallback", () => {
    const home = resolveBackdropPalette("home", "Vibe-Build", "normal", {
      colorMode: "crimson",
      sessionDim: 40,
      colorDepth: "truecolor",
    })
    expect(home.steel).toEqual(KATANA_STEEL_HD)
    expect(home.accentRamp).toEqual(KATANA_ACCENT_RAMPS.crimson)
    expect(home.dimFactor).toBe(1)

    // Dynamic dimming in active session chat (40% default) lowers luminance cleanly while keeping hue
    const session = resolveBackdropPalette("session", "Vibe-Build", "normal", {
      colorMode: "crimson",
      sessionDim: 40,
      colorDepth: "truecolor",
    })
    expect(session.dimFactor).toBeCloseTo(0.4, 2)
    expect(hexLuminance(session.edge)).toBeLessThan(hexLuminance(home.edge))
    expect(hexLuminance(session.accent)).toBeLessThan(hexLuminance(home.accent))

    // Reactive color mode adapts accent ramp per agent
    const reactiveVibe = resolveBackdropPalette("home", "Vibe-Build", "normal", { colorMode: "reactive", colorDepth: "truecolor" })
    const reactiveExploit = resolveBackdropPalette("home", "Exploit-Dev", "normal", { colorMode: "reactive", colorDepth: "truecolor" })
    const reactiveOpsec = resolveBackdropPalette("home", "OPSEC", "normal", { colorMode: "reactive", colorDepth: "truecolor" })
    const reactiveCritic = resolveBackdropPalette("home", "Critic", "normal", { colorMode: "reactive", colorDepth: "truecolor" })

    expect(reactiveVibe.accentRamp).toEqual(KATANA_ACCENT_RAMPS.crimson)
    expect(reactiveExploit.accentRamp).toEqual(KATANA_ACCENT_RAMPS["blood-red"])
    expect(reactiveOpsec.accentRamp).toEqual(KATANA_ACCENT_RAMPS["obsidian-violet"])
    expect(reactiveCritic.accentRamp).toEqual(KATANA_ACCENT_RAMPS.amber)

    // 256-color fallback produces valid quantized hex colors
    const fallback256 = resolveBackdropPalette("home", "Vibe-Build", "normal", { colorDepth: "256" })
    expect(fallback256.colorDepth).toBe("256")
    for (const c of [...fallback256.steel, ...fallback256.accentRamp]) {
      expect(c).toMatch(/^#[0-9a-f]{6}$/)
    }
    expect(quantizeHexTo256("#c81e30")).toMatch(/^#[0-9a-f]{6}$/)
  })

  test("locks exact Braille geometry between Home and Session while applying dynamic dimming and blade glint", () => {
    const homeFrame = computeBackdropFrame({
      width: 180,
      height: 50,
      view: "home",
      mode: "Vibe-Build",
      config: DEFAULT_BACKDROP_CONFIG,
      colorDepth: "truecolor",
    })
    const sessionFrame = computeBackdropFrame({
      width: 180,
      height: 50,
      view: "session",
      mode: "Sec-Audit",
      config: DEFAULT_BACKDROP_CONFIG,
      colorDepth: "truecolor",
    })
    const glintFrame = computeBackdropFrame({
      width: 180,
      height: 50,
      view: "home",
      mode: "Vibe-Build",
      config: DEFAULT_BACKDROP_CONFIG,
      glintProgress: 0.5,
      colorDepth: "truecolor",
    })

    expect(homeFrame.visible).toBe(true)
    expect(sessionFrame.visible).toBe(true)
    expect(glintFrame.visible).toBe(true)

    // Identical row count, x/y coordinates, widths, and Braille characters (zero layout shift!)
    expect(sessionFrame.rows.length).toBe(homeFrame.rows.length)
    expect(glintFrame.rows.length).toBe(homeFrame.rows.length)
    for (let i = 0; i < homeFrame.rows.length; i++) {
      const h = homeFrame.rows[i]!
      const s = sessionFrame.rows[i]!
      const g = glintFrame.rows[i]!
      expect(s.y).toBe(h.y)
      expect(s.x).toBe(h.x)
      expect(s.width).toBe(h.width)
      expect(s.text).toBe(h.text)
      expect(g.y).toBe(h.y)
      expect(g.x).toBe(h.x)
      expect(g.width).toBe(h.width)
      expect(g.text).toBe(h.text)
    }

    // Dynamic dimming actually dims colors in session vs home
    expect(hexLuminance(sessionFrame.palette.edge)).toBeLessThan(hexLuminance(homeFrame.palette.edge))

    // Blade glint modifies at least some blade span colors on the sweep frame
    const homeColors = homeFrame.rows.flatMap((r) => r.spans.map((s) => s.color)).join(",")
    const glintColors = glintFrame.rows.flatMap((r) => r.spans.map((s) => s.color)).join(",")
    expect(glintColors).not.toBe(homeColors)
  })
})

describe("mitsu/backdrop (resize geometry & /katana command)", () => {
  test("never exceeds terminal bounds and preserves aspect-locked geometry on 80x24, 120x40, 220x60, and edge sizes", () => {
    const viewports: Array<[number, number]> = [
      [80, 24],
      [120, 40],
      [220, 60],
      [160, 45],
      [115, 30],
      [78, 22],
      [60, 18],
      [44, 14],
      [43, 14],
      [30, 10],
    ]

    for (const [cols, rows] of viewports) {
      const frame = computeBackdropFrame({
        width: cols,
        height: rows,
        view: "home",
        mode: "Vibe-Build",
        config: DEFAULT_BACKDROP_CONFIG,
      })

      expect(frame.rows.length).toBeLessThanOrEqual(rows)
      const seenY = new Set<number>()
      let minX = cols
      let maxX = -1
      let minY = rows
      let maxY = -1

      for (const row of frame.rows) {
        expect(row.y).toBeGreaterThanOrEqual(0)
        expect(row.y).toBeLessThan(rows)
        expect(seenY.has(row.y)).toBe(false)
        seenY.add(row.y)

        expect(row.x).toBeGreaterThanOrEqual(0)
        expect(row.width).toBeGreaterThan(0)
        expect(row.x + row.width).toBeLessThanOrEqual(cols)
        expect(Bun.stringWidth(row.text)).toBe(row.width)
        expect(row.spans.map((s) => s.text).join("")).toBe(row.text)

        if (row.x < minX) minX = row.x
        if (row.x + row.width - 1 > maxX) maxX = row.x + row.width - 1
        if (row.y < minY) minY = row.y
        if (row.y > maxY) maxY = row.y
      }

      // On standard visible sizes (80x24, 120x40, 220x60), verify centered proportions & non-trivial coverage
      if ((cols === 80 && rows === 24) || (cols === 120 && rows === 40) || (cols === 220 && rows === 60)) {
        expect(frame.visible).toBe(true)
        const spanW = maxX - minX + 1
        const spanH = maxY - minY + 1
        expect(spanW).toBeGreaterThan(cols * 0.4)
        expect(spanH).toBeGreaterThan(rows * 0.4)
        // Roughly centered horizontally
        const centerX = (minX + maxX) / 2
        expect(Math.abs(centerX - cols / 2)).toBeLessThan(cols * 0.12)
      }
    }
  })

  test("persists all /katana subcommands (animated, static, reactive, crimson, dim <0-100>, off) to disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-katana-cmd-"))
    try {
      resetBackdropConfigCache()
      expect(getBackdropConfig(tmpDir)).toEqual(DEFAULT_BACKDROP_CONFIG)

      const status = executeKatanaCommand("status", { width: 120, height: 40, configDir: tmpDir })
      expect(status.ok).toBe(true)
      expect(status.title).toContain("animated")
      expect(status.message).toContain("crimson")
      expect(status.message).toContain("40%")

      const stat = executeKatanaCommand("static", { configDir: tmpDir })
      expect(stat.ok).toBe(true)
      expect(stat.config.animation).toBe("static")

      const anim = executeKatanaCommand("animated", { configDir: tmpDir })
      expect(anim.ok).toBe(true)
      expect(anim.config.animation).toBe("animated")

      const react = executeKatanaCommand("reactive", { configDir: tmpDir })
      expect(react.ok).toBe(true)
      expect(react.config.colorMode).toBe("reactive")

      const crim = executeKatanaCommand("crimson", { configDir: tmpDir })
      expect(crim.ok).toBe(true)
      expect(crim.config.colorMode).toBe("crimson")

      const dim35 = executeKatanaCommand("dim 35", { configDir: tmpDir })
      expect(dim35.ok).toBe(true)
      expect(dim35.config.sessionDim).toBe(35)

      const badDim = executeKatanaCommand("dim 150", { configDir: tmpDir })
      expect(badDim.ok).toBe(false)
      expect(badDim.variant).toBe("warning")

      const off = executeKatanaCommand("off", { configDir: tmpDir })
      expect(off.ok).toBe(true)
      expect(off.config.theme).toBe("none")

      // Verify reload from disk after clearing in-memory cache
      setBackdropConfig({ theme: "katana", animation: "static", colorMode: "reactive", sessionDim: 45 }, tmpDir)
      const filePath = resolveBackdropConfigPath(tmpDir)
      expect(fs.existsSync(filePath)).toBe(true)

      resetBackdropConfigCache()
      const reloaded = getBackdropConfig(tmpDir)
      expect(reloaded.theme).toBe("katana")
      expect(reloaded.animation).toBe("static")
      expect(reloaded.colorMode).toBe("reactive")
      expect(reloaded.sessionDim).toBe(45)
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
      expect(executeBackdropCommand("dim", { configDir: tmpDir }).config.intensity).toBe("subtle")
      expect(executeBackdropCommand("bright", { configDir: tmpDir }).config.intensity).toBe("vivid")
      expect(executeBackdropCommand("normal", { configDir: tmpDir }).config.intensity).toBe("normal")
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
