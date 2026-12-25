import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveBinaryPath } from "./platform.js"

export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024 // 5 MB
export const MAX_IMAGES_PER_MESSAGE = 4

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif"

export interface ImageDimensions {
  readonly width: number
  readonly height: number
}

export interface StagedImageAttachment {
  readonly index: number
  readonly path: string
  readonly filename: string
  readonly mime: SupportedImageMime
  readonly sizeBytes: number
  readonly width?: number
  readonly height?: number
  readonly dataUri: string
  readonly chipLabel: string
}

export interface ClipboardImageProbe {
  readonly platform: NodeJS.Platform
  readonly tool: string | null
  readonly available: boolean
  readonly command: string[] | null
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i

export function detectImageMagic(bytes: Uint8Array): SupportedImageMime | null {
  if (bytes.length < 12) return null
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png"
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  // WEBP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  // GIF: GIF87a or GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif"
  }
  return null
}

export function parseImageDimensions(bytes: Uint8Array, mime: SupportedImageMime): ImageDimensions | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  try {
    if (mime === "image/png" && bytes.length >= 24) {
      return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
    }
    if (mime === "image/jpeg") {
      let offset = 2
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) break
        const marker = bytes[offset + 1]!
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return { width: view.getUint16(offset + 7, false), height: view.getUint16(offset + 5, false) }
        }
        const segLen = view.getUint16(offset + 2, false)
        if (segLen < 2) break
        offset += 2 + segLen
      }
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!)
      if (chunk === "VP8X") {
        const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16))
        const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16))
        return { width: w, height: h }
      }
    }
  } catch {
    // ignore malformed header
  }
  return undefined
}

export function formatImageChip(index: number, sizeBytes: number, dims?: ImageDimensions): string {
  const kb = Math.max(1, Math.round(sizeBytes / 1024))
  const sizeText = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`
  const dimText = dims ? `${dims.width}x${dims.height} · ` : ""
  return `[IMG #${index}: ${dimText}${sizeText}]`
}

export function detectClipboardImageTool(options?: {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly resolveBin?: (cmd: string) => string | undefined
}): ClipboardImageProbe {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const resolveBin = options?.resolveBin ?? resolveBinaryPath

  if (platform === "darwin") {
    if (resolveBin("pngpaste")) {
      return { platform, tool: "pngpaste", available: true, command: ["pngpaste", "-"] }
    }
    if (resolveBin("osascript")) {
      return { platform, tool: "osascript", available: true, command: ["osascript"] }
    }
    return { platform, tool: null, available: false, command: null }
  }

  if (platform === "win32") {
    const ps = resolveBin("powershell.exe") ?? resolveBin("powershell") ?? resolveBin("pwsh")
    return {
      platform,
      tool: ps ? path.basename(ps) : null,
      available: Boolean(ps),
      command: ps ? [ps, "-NoProfile", "-Command"] : null,
    }
  }

  // Linux / BSD
  if (env.WAYLAND_DISPLAY && resolveBin("wl-paste")) {
    return { platform, tool: "wl-paste", available: true, command: ["wl-paste", "--type", "image/png"] }
  }
  if (env.DISPLAY && resolveBin("xclip")) {
    return {
      platform,
      tool: "xclip",
      available: true,
      command: ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"],
    }
  }
  if (env.DISPLAY && resolveBin("xsel")) {
    return { platform, tool: "xsel", available: true, command: ["xsel", "--clipboard", "--output"] }
  }
  if (resolveBin("wl-paste")) {
    return { platform, tool: "wl-paste", available: true, command: ["wl-paste", "--type", "image/png"] }
  }
  if (resolveBin("xclip")) {
    return {
      platform,
      tool: "xclip",
      available: true,
      command: ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"],
    }
  }
  return { platform, tool: null, available: false, command: null }
}

export function readClipboardImageBytes(options?: {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly resolveBin?: (cmd: string) => string | undefined
  readonly spawnImpl?: typeof spawnSync
}): { readonly bytes: Uint8Array; readonly mime: SupportedImageMime } | null {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const probe = detectClipboardImageTool({ platform, env, resolveBin: options?.resolveBin })
  const spawnFn = options?.spawnImpl ?? spawnSync
  if (!probe.available || !probe.tool) return null

  const tmpFile = path.join(os.tmpdir(), `mitsu-clip-${crypto.randomBytes(6).toString("hex")}.png`)
  try {
    if (platform === "darwin" && probe.tool === "osascript") {
      const script = `try
set imgData to the clipboard as «class PNGf»
set f to open for access POSIX file "${tmpFile}" with write permission
write imgData to f
close access f
end try`
      spawnFn("osascript", ["-e", script], { timeout: 3_000, shell: false })
      if (fs.existsSync(tmpFile)) {
        const bytes = new Uint8Array(fs.readFileSync(tmpFile))
        const mime = detectImageMagic(bytes)
        if (mime) return { bytes, mime }
      }
      return null
    }

    if (platform === "win32") {
      const psScript = `Add-Type -AssemblyName System.Windows.Forms; $img = [Windows.Forms.Clipboard]::GetImage(); if ($img -ne $null) { $img.Save('${tmpFile.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png) }`
      spawnFn(probe.command![0]!, ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        timeout: 4_000,
        shell: false,
      })
      if (fs.existsSync(tmpFile)) {
        const bytes = new Uint8Array(fs.readFileSync(tmpFile))
        const mime = detectImageMagic(bytes)
        if (mime) return { bytes, mime }
      }
      return null
    }

    if (probe.tool === "wl-paste") {
      const typesRes = spawnFn("wl-paste", ["--list-types"], { encoding: "utf8", timeout: 2_000, shell: false })
      const types = typeof typesRes.stdout === "string" ? typesRes.stdout : ""
      const targetMime = types.includes("image/png")
        ? "image/png"
        : types.includes("image/jpeg")
          ? "image/jpeg"
          : types.includes("image/webp")
            ? "image/webp"
            : null
      if (!targetMime) return null
      const res = spawnFn("wl-paste", ["--type", targetMime], { maxBuffer: MAX_IMAGE_ATTACHMENT_BYTES + 65536, timeout: 3_000, shell: false })
      if (res.status === 0 && res.stdout && res.stdout.length > 0) {
        const bytes = new Uint8Array(res.stdout as Buffer)
        const mime = detectImageMagic(bytes)
        if (mime) return { bytes, mime }
      }
      return null
    }

    if (probe.tool === "xclip") {
      const res = spawnFn("xclip", ["-selection", "clipboard", "-t", "image/png", "-o"], {
        maxBuffer: MAX_IMAGE_ATTACHMENT_BYTES + 65536,
        timeout: 3_000,
        shell: false,
      })
      if (res.status === 0 && res.stdout && res.stdout.length > 0) {
        const bytes = new Uint8Array(res.stdout as Buffer)
        const mime = detectImageMagic(bytes)
        if (mime) return { bytes, mime }
      }
      return null
    }

    if (probe.tool === "pngpaste") {
      const res = spawnFn("pngpaste", ["-"], { maxBuffer: MAX_IMAGE_ATTACHMENT_BYTES + 65536, timeout: 3_000, shell: false })
      if (res.status === 0 && res.stdout && res.stdout.length > 0) {
        const bytes = new Uint8Array(res.stdout as Buffer)
        const mime = detectImageMagic(bytes)
        if (mime) return { bytes, mime }
      }
      return null
    }
  } catch {
    return null
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
    } catch {
      // ignore
    }
  }
  return null
}

export function stageImageAttachment(input: {
  readonly bytes: Uint8Array
  readonly filename?: string
  readonly existingCount?: number
  readonly workspaceRoot?: string
  readonly maxBytes?: number
}): { readonly ok: true; readonly attachment: StagedImageAttachment } | { readonly ok: false; readonly error: string } {
  const existingCount = input.existingCount ?? 0
  if (existingCount >= MAX_IMAGES_PER_MESSAGE) {
    return { ok: false, error: `Maximum ${MAX_IMAGES_PER_MESSAGE} image attachments per message reached.` }
  }
  const maxBytes = input.maxBytes ?? MAX_IMAGE_ATTACHMENT_BYTES
  if (input.bytes.byteLength === 0) {
    return { ok: false, error: "Image data is empty." }
  }
  if (input.bytes.byteLength > maxBytes) {
    const mb = (input.bytes.byteLength / (1024 * 1024)).toFixed(1)
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(0)
    return { ok: false, error: `Image is too large (${mb} MB > ${limitMb} MB limit). Resize or compress before attaching.` }
  }
  const mime = detectImageMagic(input.bytes)
  if (!mime) {
    return { ok: false, error: "Unsupported or invalid image signature (expected PNG, JPEG, WEBP, or GIF)." }
  }

  const ext = mime === "image/jpeg" ? "jpg" : mime.split("/")[1]
  const index = existingCount + 1
  const dims = parseImageDimensions(input.bytes, mime)
  const dir = input.workspaceRoot
    ? path.join(path.resolve(input.workspaceRoot), ".mitsu", "attachments")
    : path.join(os.tmpdir(), "mitsucode-attachments")
  fs.mkdirSync(dir, { recursive: true })
  const filename = input.filename?.trim() || `clipboard-${Date.now()}-${index}.${ext}`
  const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_")
  const outPath = path.join(dir, safeName)
  fs.writeFileSync(outPath, input.bytes)

  const dataUri = `data:${mime};base64,${Buffer.from(input.bytes).toString("base64")}`
  return {
    ok: true,
    attachment: {
      index,
      path: outPath,
      filename: safeName,
      mime,
      sizeBytes: input.bytes.byteLength,
      width: dims?.width,
      height: dims?.height,
      dataUri,
      chipLabel: formatImageChip(index, input.bytes.byteLength, dims),
    },
  }
}

export function attachImageFromPath(
  rawPath: string,
  options?: { readonly existingCount?: number; readonly workspaceRoot?: string; readonly maxBytes?: number },
): { readonly ok: true; readonly attachment: StagedImageAttachment } | { readonly ok: false; readonly error: string } {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, "")
  if (!cleaned) return { ok: false, error: "Provide an image file path: /attach <path>" }
  const resolved = path.isAbsolute(cleaned)
    ? cleaned
    : path.resolve(options?.workspaceRoot ?? process.cwd(), cleaned)
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    return { ok: false, error: `Image file not found: ${resolved}` }
  }
  if (!IMAGE_EXT_RE.test(resolved)) {
    return { ok: false, error: `Unsupported image extension for ${path.basename(resolved)} (use .png, .jpg, .webp, .gif).` }
  }
  const stat = fs.statSync(resolved)
  const maxBytes = options?.maxBytes ?? MAX_IMAGE_ATTACHMENT_BYTES
  if (stat.size > maxBytes) {
    const mb = (stat.size / (1024 * 1024)).toFixed(1)
    return { ok: false, error: `Image ${path.basename(resolved)} is too large (${mb} MB > ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit).` }
  }
  const bytes = new Uint8Array(fs.readFileSync(resolved))
  return stageImageAttachment({
    bytes,
    filename: path.basename(resolved),
    existingCount: options?.existingCount,
    workspaceRoot: options?.workspaceRoot,
    maxBytes,
  })
}

export function buildMultimodalImagePart(attachment: StagedImageAttachment): {
  readonly type: "file"
  readonly mediaType: SupportedImageMime
  readonly url: string
  readonly filename: string
} {
  return {
    type: "file",
    mediaType: attachment.mime,
    url: attachment.dataUri,
    filename: attachment.filename,
  }
}

export function checkVisionSupport(model?: {
  readonly providerID?: string
  readonly id?: string
  readonly capabilities?: {
    readonly input?: { readonly image?: boolean } | readonly string[]
    readonly attachment?: boolean
  }
}): { readonly supported: boolean; readonly warning?: string } {
  if (!model) return { supported: true }
  const inputCap = model.capabilities?.input
  const explicit = Array.isArray(inputCap)
    ? inputCap.includes("image")
    : inputCap && typeof inputCap === "object" && "image" in inputCap
      ? inputCap.image
      : undefined
  if (explicit === false) {
    const key = model.providerID && model.id ? `${model.providerID}/${model.id}` : "Current model"
    return {
      supported: false,
      warning: `${key} does not support vision/image inputs. Switch to a vision-capable model with /models.`,
    }
  }
  return { supported: true }
}
