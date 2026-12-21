import { getKatanaAsset, KATANA_ASSET_HEIGHT, KATANA_ASSET_WIDTH } from "./katana-asset.generated"

export type BackdropView = "home" | "session"
export type BackdropMode = "Vibe-Build" | "Sec-Audit"
export type BackdropLayout = "full" | "medium" | "compact" | "none"
export type BackdropIntensity = "subtle" | "normal" | "vivid"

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
const STEEL_GAMMA = 1.15

// Unified matte dark-steel + vivid samurai crimson palette — identical in Home and Session
const KATANA_STEEL: readonly [string, string, string, string, string, string] = [
  "#24242b",
  "#353540",
  "#494957",
  "#606072",
  "#7c7c90",
  "#9c9cb0",
]

const KATANA_CRIMSON: readonly [string, string, string] = [
  "#881318",
  "#c81e24",
  "#ef4444",
]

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

/**
 * Scales a foreground color relative to the matte black base (#0b0b0c)
 * so intensity presets ("subtle", "normal", "vivid") stay visually harmonious
 * without introducing any blue/cyan shift.
 */
function scaleContrast(hex: string, factor: number): string {
  if (factor === 1) return hex
  const { r, g, b } = parseHex(hex)
  return toHex(
    BASE_BG.r + (r - BASE_BG.r) * factor,
    BASE_BG.g + (g - BASE_BG.g) * factor,
    BASE_BG.b + (b - BASE_BG.b) * factor,
  )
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
  _view: BackdropView,
  _mode: BackdropMode,
  intensity: BackdropIntensity = "normal",
): BackdropPalette {
  const rawSteel = KATANA_STEEL
  const rawCrimson = KATANA_CRIMSON
  const factor = intensity === "subtle" ? 0.65 : intensity === "vivid" ? 1.45 : 1

  const steel: readonly [string, string, string, string, string, string] =
    factor === 1
      ? rawSteel
      : [
          scaleContrast(rawSteel[0], factor),
          scaleContrast(rawSteel[1], factor),
          scaleContrast(rawSteel[2], factor),
          scaleContrast(rawSteel[3], factor),
          scaleContrast(rawSteel[4], factor),
          scaleContrast(rawSteel[5], factor),
        ]

  const crimson: readonly [string, string, string] =
    factor === 1
      ? rawCrimson
      : [
          scaleContrast(rawCrimson[0], factor),
          scaleContrast(rawCrimson[1], factor),
          scaleContrast(rawCrimson[2], factor),
        ]

  return {
    shadow: steel[0],
    flow: steel[1],
    blade: steel[2],
    edge: steel[5],
    accent: crimson[2],
    steel,
    crimson,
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
 * 6-level neutral steel shading (gamma 0.8), crimson accents, and RLE color spans.
 */
export function renderKatanaBackdrop(
  cols: number,
  rows: number,
  palette: BackdropPalette,
): readonly KatanaRenderedRow[] {
  if (cols <= 0 || rows <= 0) return []

  const asset = getKatanaAsset()
  const aw = KATANA_ASSET_WIDTH
  const ah = KATANA_ASSET_HEIGHT

  // Virtual subpixel grid (square subpixels since terminal cell aspect ~ 1:2)
  const pw = cols * 2
  const ph = rows * 4

  // Fit-contain preserving exact 16:9 aspect ratio with full-span presence (~90-94% width)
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

  // Pass 1: sample Braille masks, luminance, red channel, and initial crimson level (-1 = steel, 0..3 = crimson)
  const totalCells = cols * rows
  const cellMasks = new Uint8Array(totalCells)
  const cellPeakLum = new Uint8Array(totalCells)
  const cellPeakRed = new Uint8Array(totalCells)
  const cellCrimson = new Int8Array(totalCells).fill(-1)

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

      // 1. Direct red channel from reference (sageo knot/ribbons, inner carved tsuba accents, petals)
      if (!inBladeZone && peakRed >= CELL_CRIMSON_THRESHOLD) {
        if (peakRed >= 120) level = 2
        else if (peakRed >= 58) level = 1
        else level = 0
      }

      // 2. Fine ruby strokes inside tsuka handle wrap diamonds (x: 0.05..0.24, y: 0.42..0.68)
      if (nx >= 0.05 && nx <= 0.24 && ny >= 0.42 && ny <= 0.68 && peakLum >= 82) {
        const tsukaLevel = peakLum >= 108 ? 1 : 0
        if (tsukaLevel > level) level = tsukaLevel
      }

      // 3. Carved inner crimson accents inside tsuba guard (selective, never flooding the guard)
      if (nx >= 0.24 && nx <= 0.30 && ny >= 0.38 && ny <= 0.62 && (peakRed >= 14 || peakLum >= 100)) {
        const tsubaLevel = peakRed >= 60 || peakLum >= 114 ? 2 : 1
        if (tsubaLevel > level) level = tsubaLevel
      }

      cellCrimson[cIdx] = level
    }
  }

  // Pass 2: Highlight isolated sakura petal clusters outside the sword/scabbard body (no halo dilation)
  const visited = new Uint8Array(totalCells)
  const queue: number[] = []
  const component: number[] = []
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
        if (cellPeakRed[cur]! >= 12 || cellCrimson[cur]! >= 0) hasRedHint = true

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

      // Isolated sakura petals (1..26 cells) get crisp crimson, keeping blade/saya body untouched
      if (component.length <= 26 && (hasRedHint || component.length <= 14)) {
        // Compute centroid to avoid coloring tiny blade-edge fragments inside the blade zone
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
        // Keep the blade band (ny: 0.24..0.56) 100% pure steel; floating petals above it stay crimson
        const isBladeFragment = meanX >= 0.30 && meanX <= 0.96 && meanY >= 0.24 && meanY <= 0.56
        if (!isBladeFragment) {
          for (const idx of component) {
            const petalLevel = cellPeakLum[idx]! >= 88 || cellPeakRed[idx]! >= 40 ? 2 : 1
            if (petalLevel > cellCrimson[idx]!) {
              cellCrimson[idx] = petalLevel
            }
          }
        }
      }
    }
  }

  // Pass 3: RLE-encode rows
  const rendered: KatanaRenderedRow[] = []
  const rowChars: string[] = new Array(cols)
  const rowColors: (string | null)[] = new Array(cols)
  const rowRoles: BackdropRole[] = new Array(cols)

  for (let cy = startRow; cy <= endRow; cy++) {
    let firstActive = -1
    let lastActive = -1
    const rowIdx = cy * cols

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

      const crimsonLevel = cellCrimson[cIdx]!
      if (crimsonLevel >= 0) {
        rowColors[cx] = palette.crimson[crimsonLevel]!
        rowRoles[cx] = "a"
      } else {
        const lum = cellPeakLum[cIdx]!
        const t = Math.max(0, Math.min(1, (lum - SUBPIXEL_LUM_THRESHOLD) / (STEEL_PEAK_LUM - SUBPIXEL_LUM_THRESHOLD)))
        const curved = Math.pow(t, STEEL_GAMMA)
        const level = Math.min(5, Math.floor(curved * 6))
        rowColors[cx] = palette.steel[level]!
        rowRoles[cx] = level <= 1 ? "s" : level <= 3 ? "b" : "e"
      }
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
    const rawRole = (maskChars[i] ?? ".") as BackdropRole
    const effectiveRole: Exclude<BackdropRole, "."> =
      rawRole === "." || ch === " " ? (currentRole ?? "s") : rawRole

    if (currentRole === effectiveRole) {
      buffer += ch
    } else {
      flush()
      currentRole = effectiveRole
      buffer = ch
    }
  }
  flush()

  while (spans.length > 0 && spans[spans.length - 1]!.text.trim() === "") {
    spans.pop()
  }
  if (spans.length > 0) {
    const last = spans[spans.length - 1]!
    const trimmed = last.text.replace(/\s+$/, "")
    if (trimmed.length === 0) {
      spans.pop()
    } else if (trimmed.length !== last.text.length) {
      spans[spans.length - 1] = { ...last, text: trimmed }
    }
  }

  return spans
}
