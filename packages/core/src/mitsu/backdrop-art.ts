import { getKatanaAsset, KATANA_ASSET_HEIGHT, KATANA_ASSET_WIDTH } from "./katana-asset.generated"

export type BackdropView = "home" | "session"
export type BackdropMode = "Vibe-Build" | "Sec-Audit" | "Exploit-Dev" | "Exploiter" | "OPSEC" | "Critic"
export type BackdropLayout = "full" | "medium" | "compact" | "none"
export type BackdropIntensity = "subtle" | "normal" | "vivid"
export type KatanaColorMode = "crimson" | "reactive"
export type KatanaColorDepth = "truecolor" | "256"

export type BackdropRole = "." | "s" | "b" | "e" | "a" | "f"

export interface BackdropArtSpec {
  readonly layout: Exclude<BackdropLayout, "none">
  readonly width: number
  readonly height: number
  readonly lines: readonly string[]
  readonly mask: readonly string[]
}

export interface BackdropPalette {
  readonly shadow: string
  readonly blade: string
  readonly edge: string
  readonly accent: string
  readonly flow: string
  readonly steel: readonly [string, string, string, string, string, string]
  readonly crimson: readonly [string, string, string]
  readonly accentRamp: readonly [string, string, string, string]
  readonly glintPeak: string
  readonly dimFactor: number
  readonly colorDepth: KatanaColorDepth
}

export interface BackdropSpan {
  readonly text: string
  readonly role: Exclude<BackdropRole, ".">
  readonly color: string
}

export interface KatanaRenderedRow {
  readonly y: number
  readonly x: number
  readonly width: number
  readonly text: string
  readonly spans: readonly BackdropSpan[]
}

export interface RenderKatanaOptions {
  /** Optional blade glint sweep progress in [0, 1] along the cutting edge (undefined = static). */
  readonly glintProgress?: number
}

// Standard Unicode Braille dot bit positions for a 2x4 sub-pixel cell:
// (0,0)=0x01  (1,0)=0x08
// (0,1)=0x02  (1,1)=0x10
// (0,2)=0x04  (1,2)=0x20
// (0,3)=0x40  (1,3)=0x80
const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
] as const

const SUBPIXEL_LUM_THRESHOLD = 46
const SUBPIXEL_RED_THRESHOLD = 22
const CELL_CRIMSON_THRESHOLD = 20
const STEEL_PEAK_LUM = 122
const STEEL_GAMMA = 1.12

// 3-layer HD TrueColor steel shading:
// [0..1] dark steel spine (#232730 -> #343a46)
// [2..3] smooth hamon temper wave (#4b5563 -> #6b7280)
// [4..5] crisp cutting edge & kissaki (#9ca3af -> #cbd5e1)
export const KATANA_STEEL_HD: readonly [string, string, string, string, string, string] = [
  "#232730",
  "#343a46",
  "#4b5563",
  "#6b7280",
  "#9ca3af",
  "#cbd5e1",
]

// 4-stop volumetric accent ramps: [deep contour, dark body, rich midtone, crisp highlight]
export const KATANA_ACCENT_RAMPS: Readonly<
  Record<"crimson" | "blood-red" | "obsidian-violet" | "amber", readonly [string, string, string, string]>
> = {
  crimson: ["#3b0a10", "#8f1522", "#c81e30", "#ef4444"],
  "blood-red": ["#2d0509", "#7a0c16", "#b91c1c", "#dc2626"],
  "obsidian-violet": ["#1e1333", "#4c1d95", "#6d28d9", "#8b5cf6"],
  amber: ["#331d07", "#92400e", "#d97706", "#f59e0b"],
}

const GLINT_PEAK_BY_THEME: Readonly<Record<keyof typeof KATANA_ACCENT_RAMPS, string>> = {
  crimson: "#f1f5f9",
  "blood-red": "#fecaca",
  "obsidian-violet": "#ddd6fe",
  amber: "#fef3c7",
}

const BASE_BG = { r: 0x0b, g: 0x0b, b: 0x0c }

function parseHex(hex: string): { r: number; g: number; b: number } {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex
  return {
    r: Number.parseInt(clean.slice(0, 2), 16),
    g: Number.parseInt(clean.slice(2, 4), 16),
    b: Number.parseInt(clean.slice(4, 6), 16),
  }
}

function toHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)))
  return (
    "#" +
    clamp(r).toString(16).padStart(2, "0") +
    clamp(g).toString(16).padStart(2, "0") +
    clamp(b).toString(16).padStart(2, "0")
  )
}

export function detectTerminalColorDepth(): KatanaColorDepth {
  const colorterm = (process.env.COLORTERM ?? "").toLowerCase()
  if (colorterm.includes("truecolor") || colorterm.includes("24bit")) return "truecolor"
  const term = (process.env.TERM ?? "").toLowerCase()
  if (term.includes("256color") && !colorterm && !process.env.WT_SESSION && !process.env.TERM_PROGRAM) {
    return "256"
  }
  return "truecolor"
}

const XTERM_CUBE_STEPS = [0, 95, 135, 175, 215, 255] as const

/** Maps a 24-bit RGB hex color to the nearest standard xterm-256 palette RGB hex. */
export function quantizeHexTo256(hex: string): string {
  const { r, g, b } = parseHex(hex)

  const nearestStep = (v: number): number => {
    let best: number = XTERM_CUBE_STEPS[0]
    let bestDiff = Math.abs(v - best)
    for (let i = 1; i < XTERM_CUBE_STEPS.length; i++) {
      const cand = XTERM_CUBE_STEPS[i]!
      const diff = Math.abs(v - cand)
      if (diff < bestDiff) {
        best = cand
        bestDiff = diff
      }
    }
    return best
  }

  const cr = nearestStep(r)
  const cg = nearestStep(g)
  const cb = nearestStep(b)
  const cubeDist = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2

  // 24-step grayscale ramp: 8, 18, 28, ..., 238
  const avg = Math.round((r + g + b) / 3)
  const grayIdx = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)))
  const gv = 8 + grayIdx * 10
  const grayDist = (r - gv) ** 2 + (g - gv) ** 2 + (b - gv) ** 2

  return grayDist < cubeDist ? toHex(gv, gv, gv) : toHex(cr, cg, cb)
}

function finalizeColor(hex: string, colorDepth: KatanaColorDepth): string {
  return colorDepth === "256" ? quantizeHexTo256(hex) : hex
}

/**
 * Scales a foreground color relative to the matte dark base (#0b0b0c)
 * for intensity presets, dynamic session dimming, and edge vignetting.
 */
export function scaleContrast(hex: string, factor: number, colorDepth: KatanaColorDepth = "truecolor"): string {
  const clamped = Math.max(0, Math.min(1.6, factor))
  if (Math.abs(clamped - 1) < 0.001) return finalizeColor(hex, colorDepth)
  const { r, g, b } = parseHex(hex)
  return finalizeColor(
    toHex(
      BASE_BG.r + (r - BASE_BG.r) * clamped,
      BASE_BG.g + (g - BASE_BG.g) * clamped,
      BASE_BG.b + (b - BASE_BG.b) * clamped,
    ),
    colorDepth,
  )
}

function blendHex(fromHex: string, toColorHex: string, t: number, colorDepth: KatanaColorDepth): string {
  const clamped = Math.max(0, Math.min(1, t))
  if (clamped <= 0.001) return finalizeColor(fromHex, colorDepth)
  const a = parseHex(fromHex)
  const b = parseHex(toColorHex)
  return finalizeColor(
    toHex(a.r + (b.r - a.r) * clamped, a.g + (b.g - a.g) * clamped, a.b + (b.b - a.b) * clamped),
    colorDepth,
  )
}

export function resolveAccentThemeKey(
  mode: BackdropMode,
  colorMode: KatanaColorMode,
): keyof typeof KATANA_ACCENT_RAMPS {
  if (colorMode !== "reactive") return "crimson"
  switch (mode) {
    case "Exploit-Dev":
    case "Exploiter":
      return "blood-red"
    case "OPSEC":
    case "Sec-Audit":
      return "obsidian-violet"
    case "Critic":
      return "amber"
    case "Vibe-Build":
    default:
      return "crimson"
  }
}

export function selectBackdropLayout(cols: number, rows: number): BackdropLayout {
  if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 44 || rows < 14) {
    return "none"
  }
  if (cols >= 115 && rows >= 30) return "full"
  if (cols >= 78 && rows >= 22) return "medium"
  return "compact"
}

export function resolveBackdropPalette(
  view: BackdropView,
  mode: BackdropMode,
  intensity: BackdropIntensity = "normal",
  options?: {
    readonly colorMode?: KatanaColorMode
    readonly sessionDim?: number
    readonly colorDepth?: KatanaColorDepth
  },
): BackdropPalette {
  const colorMode = options?.colorMode ?? "crimson"
  const colorDepth = options?.colorDepth ?? detectTerminalColorDepth()
  const sessionDimPct = options?.sessionDim ?? 40
  const dimFactor = view === "session" ? Math.max(0, Math.min(1, sessionDimPct / 100)) : 1
  const intensityFactor = intensity === "subtle" ? 0.65 : intensity === "vivid" ? 1.3 : 1
  const totalFactor = intensityFactor * dimFactor

  const themeKey = resolveAccentThemeKey(mode, colorMode)
  const rawSteel = KATANA_STEEL_HD
  const rawAccent = KATANA_ACCENT_RAMPS[themeKey]
  const rawGlintPeak = GLINT_PEAK_BY_THEME[themeKey]

  const steel: readonly [string, string, string, string, string, string] = [
    scaleContrast(rawSteel[0], totalFactor, colorDepth),
    scaleContrast(rawSteel[1], totalFactor, colorDepth),
    scaleContrast(rawSteel[2], totalFactor, colorDepth),
    scaleContrast(rawSteel[3], totalFactor, colorDepth),
    scaleContrast(rawSteel[4], totalFactor, colorDepth),
    scaleContrast(rawSteel[5], totalFactor, colorDepth),
  ]

  const accentRamp: readonly [string, string, string, string] = [
    scaleContrast(rawAccent[0], totalFactor, colorDepth),
    scaleContrast(rawAccent[1], totalFactor, colorDepth),
    scaleContrast(rawAccent[2], totalFactor, colorDepth),
    scaleContrast(rawAccent[3], totalFactor, colorDepth),
  ]

  const crimson: readonly [string, string, string] = [accentRamp[1], accentRamp[2], accentRamp[3]]
  const glintPeak = scaleContrast(rawGlintPeak, totalFactor, colorDepth)

  return {
    shadow: steel[0],
    flow: steel[1],
    blade: steel[2],
    edge: steel[5],
    accent: accentRamp[3],
    steel,
    crimson,
    accentRamp,
    glintPeak,
    dimFactor,
    colorDepth,
  }
}

export function roleColor(role: Exclude<BackdropRole, ".">, palette: BackdropPalette): string {
  switch (role) {
    case "s":
      return palette.shadow
    case "b":
      return palette.blade
    case "e":
      return palette.edge
    case "a":
      return palette.accent
    case "f":
      return palette.flow
  }
}

/**
 * Renders the 640x360 MAX-pooled katana engraving onto a cols x rows terminal grid
 * using Unicode Braille (U+2800..U+28FF), fit-contain centered in 2x4 subpixels,
 * 3-layer HD TrueColor steel + hamon wave + 4-stop volumetric crimson tsuba/tsuka,
 * edge vignetting, optional blade glint sweep, and RLE color spans.
 */
export function renderKatanaBackdrop(
  cols: number,
  rows: number,
  palette: BackdropPalette,
  options?: RenderKatanaOptions,
): readonly KatanaRenderedRow[] {
  if (cols <= 0 || rows <= 0) return []

  const asset = getKatanaAsset()
  const aw = KATANA_ASSET_WIDTH
  const ah = KATANA_ASSET_HEIGHT

  // Virtual subpixel grid (square subpixels since terminal cell aspect ~ 1:2)
  const pw = cols * 2
  const ph = rows * 4

  // Fit-contain preserving exact 16:9 aspect ratio with full-span presence
  const scale = Math.min(pw / aw, ph / ah)
  const drawW = Math.max(2, Math.round(aw * scale))
  const drawH = Math.max(4, Math.round(ah * scale))
  const offsetX = Math.floor((pw - drawW) / 2)
  const offsetY = Math.floor((ph - drawH) / 2)

  // Precompute source asset X/Y ranges for each drawn subpixel for fast MAX-pooling
  const srcX0 = new Int16Array(drawW)
  const srcX1 = new Int16Array(drawW)
  for (let dx = 0; dx < drawW; dx++) {
    const x0 = Math.floor((dx * aw) / drawW)
    const x1 = Math.min(aw, Math.max(x0 + 1, Math.ceil(((dx + 1) * aw) / drawW)))
    srcX0[dx] = x0
    srcX1[dx] = x1
  }

  const srcY0 = new Int16Array(drawH)
  const srcY1 = new Int16Array(drawH)
  for (let dy = 0; dy < drawH; dy++) {
    const y0 = Math.floor((dy * ah) / drawH)
    const y1 = Math.min(ah, Math.max(y0 + 1, Math.ceil(((dy + 1) * ah) / drawH)))
    srcY0[dy] = y0
    srcY1[dy] = y1
  }

  const startRow = Math.max(0, Math.floor(offsetY / 4))
  const endRow = Math.min(rows - 1, Math.floor((offsetY + drawH - 1) / 4))
  const startCol = Math.max(0, Math.floor(offsetX / 2))
  const endCol = Math.min(cols - 1, Math.floor((offsetX + drawW - 1) / 2))

  // Pass 1: sample Braille masks, luminance, red channel, and 4-stop accent level (-1 = steel, 0..3 = accentRamp)
  const totalCells = cols * rows
  const cellMasks = new Uint8Array(totalCells)
  const cellPeakLum = new Uint8Array(totalCells)
  const cellPeakRed = new Uint8Array(totalCells)
  const cellAccent = new Int8Array(totalCells).fill(-1)

  for (let cy = startRow; cy <= endRow; cy++) {
    const ny = (cy * 4 + 2 - offsetY) / drawH
    const rowIdx = cy * cols

    for (let cx = startCol; cx <= endCol; cx++) {
      let mask = 0
      let peakLum = 0
      let peakRed = 0

      for (let sy = 0; sy < 4; sy++) {
        const dy = cy * 4 + sy - offsetY
        if (dy < 0 || dy >= drawH) continue
        const ay0 = srcY0[dy]!
        const ay1 = srcY1[dy]!
        const bitRow = BRAILLE_BITS[sy]!

        for (let sx = 0; sx < 2; sx++) {
          const dx = cx * 2 + sx - offsetX
          if (dx < 0 || dx >= drawW) continue
          const ax0 = srcX0[dx]!
          const ax1 = srcX1[dx]!

          let subMaxLum = 0
          let subMaxRed = 0
          let subSumLum = 0
          let subCount = 0
          for (let ay = ay0; ay < ay1; ay++) {
            const rowBase = ay * aw * 2
            for (let ax = ax0; ax < ax1; ax++) {
              const idx = rowBase + ax * 2
              const lv = asset[idx]!
              if (lv > subMaxLum) subMaxLum = lv
              subSumLum += lv
              subCount++
              const rv = asset[idx + 1]!
              if (rv > subMaxRed) subMaxRed = rv
            }
          }

          // Contrast-preserving estimator trims soft gray halos while keeping fine engraving crisp
          const effLum = subCount > 0 ? 0.65 * subMaxLum + 0.35 * (subSumLum / subCount) : 0
          if (effLum >= SUBPIXEL_LUM_THRESHOLD || subMaxRed >= SUBPIXEL_RED_THRESHOLD) {
            mask |= bitRow[sx]!
            if (subMaxLum > peakLum) peakLum = subMaxLum
            if (subMaxRed > peakRed) peakRed = subMaxRed
          }
        }
      }

      if (mask === 0) continue

      const cIdx = rowIdx + cx
      cellMasks[cIdx] = mask
      cellPeakLum[cIdx] = peakLum
      cellPeakRed[cIdx] = peakRed

      const nx = (cx * 2 + 1 - offsetX) / drawW
      let level = -1

      // Blade zone (nagasa) stays 100% pure cold steel — no red speckles on blade/hamon/tip
      const inBladeZone = nx >= 0.30 && nx <= 0.96 && ny >= 0.14 && ny <= 0.56

      // 1. Direct red channel from reference (sageo knot/ribbons, carved tsuba accents, petals)
      if (!inBladeZone && peakRed >= CELL_CRIMSON_THRESHOLD) {
        if (peakRed >= 135) level = 3
        else if (peakRed >= 80) level = 2
        else if (peakRed >= 40) level = 1
        else level = 0
      }

      // 2. Rhythmic tsuka-ito handle wrap diamond contrast (x: 0.05..0.24, y: 0.42..0.68)
      if (nx >= 0.05 && nx <= 0.24 && ny >= 0.42 && ny <= 0.68 && peakLum >= 78) {
        // Subtle diamond parity keeps dark graphite wraps alternating with deep crimson glow
        const wrapPhase = Math.sin((nx * 36 + ny * 18) * Math.PI)
        if (wrapPhase > -0.15 || peakLum >= 104) {
          const tsukaLevel = peakLum >= 112 ? 2 : peakLum >= 92 ? 1 : 0
          if (tsukaLevel > level) level = tsukaLevel
        }
      }

      // 3. Volumetric multi-stop crimson facets on tsuba guard (x: 0.24..0.30, y: 0.38..0.62)
      if (nx >= 0.24 && nx <= 0.30 && ny >= 0.38 && ny <= 0.62 && (peakRed >= 14 || peakLum >= 88)) {
        const tsubaLevel = peakRed >= 95 || peakLum >= 118 ? 3 : peakRed >= 45 || peakLum >= 104 ? 2 : peakLum >= 94 ? 1 : 0
        if (tsubaLevel > level) level = tsubaLevel
      }

      cellAccent[cIdx] = level
    }
  }

  // Pass 2: Highlight delicate micro-sparks/petals outside the sword body & central reading area
  const visited = new Uint8Array(totalCells)
  const queue: number[] = []
  const component: number[] = []
  let keptSparks = 0
  const MAX_SPARK_CLUSTERS = 5

  for (let cy = startRow; cy <= endRow; cy++) {
    for (let cx = startCol; cx <= endCol; cx++) {
      const startIdx = cy * cols + cx
      if (cellMasks[startIdx]! === 0 || visited[startIdx]!) continue

      queue.length = 0
      component.length = 0
      visited[startIdx] = 1
      queue.push(startIdx)

      let hasRedHint = false
      let qHead = 0
      while (qHead < queue.length) {
        const cur = queue[qHead++]!
        component.push(cur)
        if (cellPeakRed[cur]! >= 12 || cellAccent[cur]! >= 0) hasRedHint = true

        const curY = Math.floor(cur / cols)
        const curX = cur - curY * cols
        for (let dy = -1; dy <= 1; dy++) {
          const ny = curY + dy
          if (ny < startRow || ny > endRow) continue
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue
            const nx = curX + dx
            if (nx < startCol || nx > endCol) continue
            const nIdx = ny * cols + nx
            if (cellMasks[nIdx]! !== 0 && !visited[nIdx]!) {
              visited[nIdx] = 1
              queue.push(nIdx)
            }
          }
        }
      }

      // Isolated petal/spark clusters (1..26 cells)
      if (component.length <= 26 && (hasRedHint || component.length <= 14)) {
        let sumX = 0
        let sumY = 0
        for (const idx of component) {
          const py = Math.floor(idx / cols)
          const px = idx - py * cols
          sumX += (px * 2 + 1 - offsetX) / drawW
          sumY += (py * 4 + 2 - offsetY) / drawH
        }
        const meanX = sumX / component.length
        const meanY = sumY / component.length

        const isBladeFragment = meanX >= 0.30 && meanX <= 0.96 && meanY >= 0.24 && meanY <= 0.56
        const inCenterReadingZone = meanX >= 0.28 && meanX <= 0.74 && meanY >= 0.50 && meanY <= 0.78

        if (!isBladeFragment && !inCenterReadingZone) {
          if (keptSparks < MAX_SPARK_CLUSTERS) {
            keptSparks++
            for (const idx of component) {
              const petalLevel = cellPeakLum[idx]! >= 96 || cellPeakRed[idx]! >= 55 ? 3 : 2
              if (petalLevel > cellAccent[idx]!) {
                cellAccent[idx] = petalLevel
              }
            }
          } else {
            // Trim excess detached noise outside the 5 curated micro-sparks
            for (const idx of component) {
              if (!hasRedHint && component.length <= 6) {
                cellMasks[idx] = 0
              }
            }
          }
        }
      }
    }
  }

  // Pass 3: RLE-encode rows with 3-layer hamon steel, edge vignette, and optional blade glint
  const glintProgress = options?.glintProgress
  const hasGlint = glintProgress !== undefined && Number.isFinite(glintProgress) && glintProgress >= 0 && glintProgress <= 1
  const glintCenterX = hasGlint ? 0.30 + glintProgress * 0.66 : -1

  const rendered: KatanaRenderedRow[] = []
  const rowChars: string[] = new Array(cols)
  const rowColors: (string | null)[] = new Array(cols)
  const rowRoles: BackdropRole[] = new Array(cols)

  for (let cy = startRow; cy <= endRow; cy++) {
    let firstActive = -1
    let lastActive = -1
    const rowIdx = cy * cols
    const ny = (cy * 4 + 2 - offsetY) / drawH

    // Soft vertical vignette near top/bottom edges
    const vEdgeDist = Math.min(ny, 1 - ny)
    const vVignette = vEdgeDist < 0.08 ? Math.max(0.45, vEdgeDist / 0.08) : 1

    for (let cx = startCol; cx <= endCol; cx++) {
      const cIdx = rowIdx + cx
      const mask = cellMasks[cIdx]!
      if (mask === 0) {
        rowChars[cx] = " "
        rowColors[cx] = null
        rowRoles[cx] = "."
        continue
      }

      if (firstActive === -1) firstActive = cx
      lastActive = cx
      rowChars[cx] = String.fromCharCode(0x2800 + mask)

      const nx = (cx * 2 + 1 - offsetX) / drawW
      const hEdgeDist = Math.min(nx, 1 - nx)
      const hVignette = hEdgeDist < 0.05 ? Math.max(0.5, hEdgeDist / 0.05) : 1
      const vignette = vVignette * hVignette

      const accentLevel = cellAccent[cIdx]!
      let finalColor: string
      let role: Exclude<BackdropRole, ".">

      if (accentLevel >= 0) {
        finalColor = palette.accentRamp[accentLevel]!
        role = "a"
      } else {
        const lum = cellPeakLum[cIdx]!
        let t = Math.max(0, Math.min(1, (lum - SUBPIXEL_LUM_THRESHOLD) / (STEEL_PEAK_LUM - SUBPIXEL_LUM_THRESHOLD)))

        // Smooth sinusoidal hamon temper wave along the curved sori blade
        const inBladeZone = nx >= 0.30 && nx <= 0.96 && ny >= 0.14 && ny <= 0.56
        if (inBladeZone && t > 0.25 && t < 0.85) {
          const hamonWave = Math.sin(nx * 26 + ny * 8) * 0.07
          t = Math.max(0, Math.min(1, t + hamonWave))
        }

        const curved = Math.pow(t, STEEL_GAMMA)
        const level = Math.min(5, Math.floor(curved * 6))
        finalColor = palette.steel[level]!
        role = level <= 1 ? "s" : level <= 3 ? "b" : "e"

        // Blade glint: gentle +25-30% steel highlight gliding along the cutting edge
        if (hasGlint && inBladeZone && level >= 3) {
          const dist = Math.abs(nx - glintCenterX)
          if (dist < 0.11) {
            const strength = Math.exp(-((dist / 0.045) ** 2)) * 0.30
            if (strength > 0.04) {
              finalColor = blendHex(finalColor, palette.glintPeak, strength, palette.colorDepth)
              role = "e"
            }
          }
        }
      }

      if (vignette < 0.99) {
        finalColor = scaleContrast(finalColor, vignette, palette.colorDepth)
      }

      rowColors[cx] = finalColor
      rowRoles[cx] = role
    }

    if (firstActive === -1) continue

    const spans: BackdropSpan[] = []
    let curColor = rowColors[firstActive] ?? palette.shadow
    let curRole: Exclude<BackdropRole, "."> =
      rowRoles[firstActive] === "." ? "s" : (rowRoles[firstActive] as Exclude<BackdropRole, ".">)
    let buf = rowChars[firstActive]!

    for (let cx = firstActive + 1; cx <= lastActive; cx++) {
      const ch = rowChars[cx]!
      const col = rowColors[cx]
      const nextColor = col ?? curColor
      const nextRole: Exclude<BackdropRole, "."> =
        col === null || rowRoles[cx] === "." ? curRole : (rowRoles[cx] as Exclude<BackdropRole, ".">)

      if (nextColor === curColor) {
        buf += ch
      } else {
        spans.push({ text: buf, role: curRole, color: curColor })
        curColor = nextColor
        curRole = nextRole
        buf = ch
      }
    }
    spans.push({ text: buf, role: curRole, color: curColor })

    const text = spans.map((s) => s.text).join("")
    const rowWidth = lastActive - firstActive + 1
    rendered.push({
      y: cy,
      x: firstActive,
      width: rowWidth,
      text,
      spans,
    })
  }

  return rendered
}

function buildArtSpec(layout: Exclude<BackdropLayout, "none">, cols: number, rows: number): BackdropArtSpec {
  const palette = resolveBackdropPalette("home", "Vibe-Build", "normal")
  const rendered = renderKatanaBackdrop(cols, rows, palette)
  const rowMap = new Map<number, KatanaRenderedRow>()
  for (const r of rendered) rowMap.set(r.y, r)

  const lines: string[] = []
  const mask: string[] = []

  for (let y = 0; y < rows; y++) {
    const r = rowMap.get(y)
    if (!r) {
      lines.push(" ".repeat(cols))
      mask.push(".".repeat(cols))
      continue
    }
    const lineArr = new Array<string>(cols).fill(" ")
    const maskArr = new Array<string>(cols).fill(".")
    let col = r.x
    for (const span of r.spans) {
      for (const ch of span.text) {
        if (col < cols) {
          lineArr[col] = ch
          maskArr[col] = ch === " " ? "." : span.role
        }
        col++
      }
    }
    lines.push(lineArr.join(""))
    mask.push(maskArr.join(""))
  }

  return { layout, width: cols, height: rows, lines, mask }
}

/** Pre-sampled reference specs for static layout inspection and tests. */
export const BACKDROP_ART: Readonly<Record<Exclude<BackdropLayout, "none">, BackdropArtSpec>> = {
  full: buildArtSpec("full", 120, 34),
  medium: buildArtSpec("medium", 84, 24),
  compact: buildArtSpec("compact", 48, 14),
}

/**
 * Run-length encodes a clipped line + mask pair into minimal colored spans.
 */
export function encodeBackdropSpans(
  lineChars: readonly string[],
  maskChars: readonly string[],
  palette: BackdropPalette,
): BackdropSpan[] {
  const spans: BackdropSpan[] = []
  let currentRole: Exclude<BackdropRole, "."> | null = null
  let buffer = ""

  const flush = () => {
    if (!buffer || !currentRole) return
    spans.push({
      text: buffer,
      role: currentRole,
      color: roleColor(currentRole, palette),
    })
    buffer = ""
  }

  for (let i = 0; i < lineChars.length; i++) {
    const ch = lineChars[i]!
    const rawRole = maskChars[i] as BackdropRole | undefined
    const role: Exclude<BackdropRole, "."> =
      rawRole === "s" || rawRole === "b" || rawRole === "e" || rawRole === "a" || rawRole === "f"
        ? rawRole
        : currentRole ?? "s"

    if (role !== currentRole) {
      flush()
      currentRole = role
    }
    buffer += ch
  }

  flush()
  return spans
}
