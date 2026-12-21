import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  BACKDROP_ART,
  resolveBackdropPalette,
  selectBackdropLayout,
} from "../../src/mitsu/backdrop-art"
import {
  computeBackdropFrame,
  DEFAULT_BACKDROP_CONFIG,
  executeBackdropCommand,
  getBackdropConfig,
  resetBackdropConfigCache,
  resolveBackdropConfigPath,
  setBackdropConfig,
} from "../../src/mitsu/backdrop"

describe("mitsu/backdrop-art", () => {
  test("selects full, medium, compact, and none layouts accurately", () => {
    expect(selectBackdropLayout(160, 45)).toBe("full")
    expect(selectBackdropLayout(115, 30)).toBe("full")
    expect(selectBackdropLayout(100, 30)).toBe("medium")
    expect(selectBackdropLayout(114, 29)).toBe("medium")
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

  test("resolves identical dark-steel-and-crimson palette with 0% blue for home and session", () => {
    const homeVibe = resolveBackdropPalette("home", "Vibe-Build", "normal")
    const homeAudit = resolveBackdropPalette("home", "Sec-Audit", "normal")
    const sessionVibe = resolveBackdropPalette("session", "Vibe-Build", "normal")
    const sessionAudit = resolveBackdropPalette("session", "Sec-Audit", "normal")

    expect(homeVibe.steel).toEqual(["#24242b", "#353540", "#494957", "#606072", "#7c7c90", "#9c9cb0"])
    expect(homeVibe.crimson).toEqual(["#881318", "#c81e24", "#ef4444"])
    expect(homeVibe.shadow).toBe("#24242b")
    expect(homeVibe.edge).toBe("#9c9cb0")
    expect(homeVibe.accent).toBe("#ef4444")

    // Home and Session palettes must be 100% identical across all modes
    expect(homeAudit).toEqual(homeVibe)
    expect(sessionVibe).toEqual(homeVibe)
    expect(sessionAudit).toEqual(homeVibe)

    const subtleHome = resolveBackdropPalette("home", "Vibe-Build", "subtle")
    const subtleSession = resolveBackdropPalette("session", "Sec-Audit", "subtle")
    const vividHome = resolveBackdropPalette("home", "Vibe-Build", "vivid")
    const vividSession = resolveBackdropPalette("session", "Sec-Audit", "vivid")
    expect(subtleSession).toEqual(subtleHome)
    expect(vividSession).toEqual(vividHome)
    expect(subtleHome.blade).not.toBe(homeVibe.blade)
    expect(vividHome.blade).not.toBe(homeVibe.blade)
    expect(subtleHome.blade).not.toBe(vividHome.blade)
    expect(subtleHome.crimson[1]).not.toBe(homeVibe.crimson[1])
    expect(vividHome.crimson[1]).not.toBe(homeVibe.crimson[1])
  })

  test("renders identical 180x50 katana in home and session with 15%..20% crimson, <3% blade red, 0 blue, and 0 center artifacts", () => {
    const homeFrame = computeBackdropFrame({
      width: 180,
      height: 50,
      view: "home",
      mode: "Vibe-Build",
      config: DEFAULT_BACKDROP_CONFIG,
    })
    const sessionFrame = computeBackdropFrame({
      width: 180,
      height: 50,
      view: "session",
      mode: "Sec-Audit",
      config: DEFAULT_BACKDROP_CONFIG,
    })

    expect(homeFrame.visible).toBe(true)
    expect(homeFrame.layout).toBe("full")
    expect(sessionFrame.visible).toBe(true)
    expect(sessionFrame.layout).toBe("full")

    // Pixel-for-pixel identical geometry, Braille strings, spans, and colors between Home and Session
    expect(sessionFrame.palette).toEqual(homeFrame.palette)
    expect(sessionFrame.rows).toBe(homeFrame.rows)
    expect(sessionFrame.rows.length).toBe(homeFrame.rows.length)

    const analyze = (frame: typeof homeFrame) => {
      let minX = 180
      let maxX = -1
      let activeCells = 0
      let blueCells = 0
      let crimsonCells = 0
      let bladeActiveCells = 0
      let bladeRedCells = 0
      let nonBrailleCells = 0
      let centerArtifacts = 0

      for (const row of frame.rows) {
        let col = row.x
        for (const span of row.spans) {
          const hex = span.color.slice(1)
          const r = Number.parseInt(hex.slice(0, 2), 16)
          const g = Number.parseInt(hex.slice(2, 4), 16)
          const b = Number.parseInt(hex.slice(4, 6), 16)
          const isBlue = b - Math.max(r, g) > 20
          const isCrimson = span.role === "a" || r - Math.max(g, b) > 35

          for (const ch of span.text) {
            if (ch !== " ") {
              activeCells++
              const code = ch.charCodeAt(0)
              if (code < 0x2801 || code > 0x28ff) nonBrailleCells++
              if (col < minX) minX = col
              if (col > maxX) maxX = col
              if (isBlue) blueCells++
              if (isCrimson) crimsonCells++
              if (col >= 56 && col <= 124 && row.y >= 27 && row.y <= 30) {
                centerArtifacts++
              }
              const nx = col / 180
              const ny = row.y / 50
              if (nx >= 0.35 && nx <= 0.95 && ny >= 0.16 && ny <= 0.52) {
                bladeActiveCells++
                if (isCrimson) bladeRedCells++
              }
            }
            col++
          }
        }
      }

      return {
        widthCoverage: (maxX - minX + 1) / 180,
        crimsonRatio: crimsonCells / activeCells,
        bladeRedRatio: bladeRedCells / Math.max(1, bladeActiveCells),
        blueCells,
        nonBrailleCells,
        centerArtifacts,
      }
    }

    const homeStats = analyze(homeFrame)
    const sessionStats = analyze(sessionFrame)
    expect(sessionStats).toEqual(homeStats)

    expect(homeStats.nonBrailleCells).toBe(0)
    expect(homeStats.widthCoverage).toBeGreaterThanOrEqual(0.85)
    expect(homeStats.blueCells).toBe(0)
    expect(homeStats.crimsonRatio).toBeGreaterThanOrEqual(0.15)
    expect(homeStats.crimsonRatio).toBeLessThanOrEqual(0.2)
    expect(homeStats.bladeRedRatio).toBeLessThan(0.03)
    expect(homeStats.centerArtifacts).toBe(0)
  })
})

describe("mitsu/backdrop", () => {
  test("never exceeds terminal cols or rows across any viewport size", () => {
    const viewports: Array<[number, number]> = [
      [160, 45],
      [115, 30],
      [114, 29],
      [100, 30],
      [78, 22],
      [60, 18],
      [44, 14],
      [43, 14],
      [30, 10],
      [200, 50],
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
      }
    }
  })

  test("persists in session when persist=always and hides in session when persist=home-only", () => {
    const alwaysSession = computeBackdropFrame({
      width: 120,
      height: 36,
      view: "session",
      mode: "Sec-Audit",
      config: { theme: "katana", persist: "always", intensity: "normal" },
    })
    expect(alwaysSession.visible).toBe(true)
    expect(alwaysSession.layout).toBe("full")
    expect(alwaysSession.rows.length).toBeGreaterThan(10)
    expect(alwaysSession.palette.shadow).toBe("#24242b")

    const homeOnlySession = computeBackdropFrame({
      width: 120,
      height: 36,
      view: "session",
      mode: "Vibe-Build",
      config: { theme: "katana", persist: "home-only", intensity: "normal" },
    })
    expect(homeOnlySession.visible).toBe(false)
    expect(homeOnlySession.rows).toHaveLength(0)

    const homeOnlyHome = computeBackdropFrame({
      width: 120,
      height: 36,
      view: "home",
      mode: "Vibe-Build",
      config: { theme: "katana", persist: "home-only", intensity: "normal" },
    })
    expect(homeOnlyHome.visible).toBe(true)
    expect(homeOnlyHome.layout).toBe("full")
  })

  test("parses all /bg subcommands and persists config to disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-backdrop-test-"))
    try {
      resetBackdropConfigCache()
      expect(getBackdropConfig(tmpDir)).toEqual(DEFAULT_BACKDROP_CONFIG)

      const status = executeBackdropCommand("status", { width: 140, height: 40, configDir: tmpDir })
      expect(status.ok).toBe(true)
      expect(status.title).toContain("katana")
      expect(status.message).toContain("always")
      expect(status.message).toContain("normal")
      expect(status.message).toContain("140×40")

      const off = executeBackdropCommand("off", { configDir: tmpDir })
      expect(off.ok).toBe(true)
      expect(off.config.theme).toBe("none")

      const on = executeBackdropCommand("katana", { configDir: tmpDir })
      expect(on.ok).toBe(true)
      expect(on.config.theme).toBe("katana")

      const persistOff = executeBackdropCommand("persist off", { configDir: tmpDir })
      expect(persistOff.ok).toBe(true)
      expect(persistOff.config.persist).toBe("home-only")

      const persistOn = executeBackdropCommand("persist on", { configDir: tmpDir })
      expect(persistOn.ok).toBe(true)
      expect(persistOn.config.persist).toBe("always")

      const dim = executeBackdropCommand("dim", { configDir: tmpDir })
      expect(dim.ok).toBe(true)
      expect(dim.config.intensity).toBe("subtle")

      const bright = executeBackdropCommand("bright", { configDir: tmpDir })
      expect(bright.ok).toBe(true)
      expect(bright.config.intensity).toBe("vivid")

      const normal = executeBackdropCommand("normal", { configDir: tmpDir })
      expect(normal.ok).toBe(true)
      expect(normal.config.intensity).toBe("normal")

      const toggled = executeBackdropCommand("toggle", { configDir: tmpDir })
      expect(toggled.ok).toBe(true)
      expect(toggled.config.theme).toBe("none")

      const invalid = executeBackdropCommand("unknown-arg", { configDir: tmpDir })
      expect(invalid.ok).toBe(false)
      expect(invalid.variant).toBe("warning")

      const invalidPersist = executeBackdropCommand("persist maybe", { configDir: tmpDir })
      expect(invalidPersist.ok).toBe(false)

      // Verify persistence across cache clear
      setBackdropConfig({ theme: "katana", persist: "always", intensity: "vivid" }, tmpDir)
      const filePath = resolveBackdropConfigPath(tmpDir)
      expect(fs.existsSync(filePath)).toBe(true)

      resetBackdropConfigCache()
      const reloaded = getBackdropConfig(tmpDir)
      expect(reloaded).toEqual({ theme: "katana", persist: "always", intensity: "vivid" })
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
