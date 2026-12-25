import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { addAuditSessionNote } from "./audit-state.js"
import { mergeScanResults } from "./findings-store.js"
import { resolveBinaryPath } from "./platform.js"
import { createFindingId, type Finding } from "./scanner.js"

export type BinaryFormat = "ELF" | "PE" | "Mach-O" | "Unknown"

export interface BinarySectionInfo {
  readonly name: string
  readonly offset: number
  readonly size: number
  readonly virtualAddress: number
  readonly entropy: number
  readonly highEntropy: boolean
}

export interface BinaryProtections {
  readonly pie?: boolean
  readonly nx?: boolean
  readonly relro?: "none" | "partial" | "full"
  readonly canary?: boolean
  readonly aslr?: boolean
  readonly dep?: boolean
  readonly cfg?: boolean
}

export interface ClassifiedStrings {
  readonly urls: readonly string[]
  readonly ips: readonly string[]
  readonly paths: readonly string[]
  readonly commands: readonly string[]
  readonly secrets: readonly string[]
  readonly flags: readonly string[]
  readonly dangerousApis: readonly string[]
  readonly totalExtracted: number
}

export interface RevAnalysisReport {
  readonly filePath: string
  readonly sizeBytes: number
  readonly sha256: string
  readonly format: BinaryFormat
  readonly bits: 32 | 64 | null
  readonly endian: "LE" | "BE" | null
  readonly arch: string
  readonly binaryType: string
  readonly entryPoint: string | null
  readonly protections: BinaryProtections
  readonly sections: readonly BinarySectionInfo[]
  readonly imports: readonly string[]
  readonly packers: readonly string[]
  readonly strings: ClassifiedStrings
  readonly availableTools: readonly string[]
}

const HIGH_ENTROPY_THRESHOLD = 7.2
const DANGEROUS_APIS = new Set([
  "system", "execve", "execl", "execvp", "popen", "strcpy", "strcat", "gets", "sprintf", "vsprintf",
  "scanf", "memcpy", "VirtualAlloc", "VirtualProtect", "WriteProcessMemory", "CreateRemoteThread",
  "LoadLibraryA", "LoadLibraryW", "GetProcAddress", "WinExec", "ShellExecuteA", "ptrace", "mprotect",
])

const RE_TOOLS = ["objdump", "readelf", "nm", "r2", "radare2", "gdb", "file", "strings"] as const

export function detectReTools(resolveBin: (cmd: string) => string | undefined = resolveBinaryPath): readonly string[] {
  const found: string[] = []
  for (const t of RE_TOOLS) {
    if (resolveBin(t)) found.push(t)
  }
  return found
}

export function computeByteEntropy(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0
  const freq = new Uint32Array(256)
  for (let i = 0; i < bytes.length; i++) freq[bytes[i]!]++
  let entropy = 0
  const len = bytes.length
  for (let i = 0; i < 256; i++) {
    const c = freq[i]!
    if (c === 0) continue
    const p = c / len
    entropy -= p * Math.log2(p)
  }
  return Number(entropy.toFixed(2))
}

function readCString(buf: Buffer, offset: number, maxLen = 128): string {
  if (offset < 0 || offset >= buf.length) return ""
  let end = offset
  const limit = Math.min(buf.length, offset + maxLen)
  while (end < limit && buf[end] !== 0) end++
  return buf.subarray(offset, end).toString("utf8")
}

function parseElf(buf: Buffer): {
  bits: 32 | 64
  endian: "LE" | "BE"
  arch: string
  binaryType: string
  entryPoint: string
  protections: BinaryProtections
  sections: BinarySectionInfo[]
  imports: string[]
} {
  const is64 = buf[4] === 2
  const le = buf[5] === 1
  const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o))
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o))
  const u64 = (o: number) => (le ? Number(buf.readBigUInt64LE(o)) : Number(buf.readBigUInt64BE(o)))

  const eType = u16(16)
  const eMachine = u16(18)
  const entry = is64 ? u64(24) : u32(24)
  const phoff = is64 ? u64(32) : u32(28)
  const shoff = is64 ? u64(40) : u32(32)
  const phentsize = u16(is64 ? 54 : 42)
  const phnum = u16(is64 ? 56 : 44)
  const shentsize = u16(is64 ? 58 : 46)
  const shnum = u16(is64 ? 60 : 48)
  const shstrndx = u16(is64 ? 62 : 50)

  const archMap: Record<number, string> = {
    3: "x86",
    40: "arm",
    62: "x86_64",
    183: "aarch64",
    243: "riscv",
  }
  const typeMap: Record<number, string> = { 1: "REL", 2: "EXEC", 3: "DYN", 4: "CORE" }

  let nx: boolean | undefined
  let hasRelro = false
  let hasBindNow = false

  if (phoff > 0 && phentsize >= 32 && phnum > 0) {
    for (let i = 0; i < phnum; i++) {
      const off = phoff + i * phentsize
      if (off + phentsize > buf.length) break
      const pType = u32(off)
      if (pType === 0x6474e551) {
        // PT_GNU_STACK
        const pFlags = is64 ? u32(off + 4) : u32(off + 24)
        nx = (pFlags & 0x1) === 0
      } else if (pType === 0x6474e552) {
        // PT_GNU_RELRO
        hasRelro = true
      }
    }
  }

  const sections: BinarySectionInfo[] = []
  let shstrOffset = 0
  if (shoff > 0 && shentsize >= 40 && shnum > 0 && shstrndx < shnum) {
    const strHdr = shoff + shstrndx * shentsize
    if (strHdr + shentsize <= buf.length) {
      shstrOffset = is64 ? u64(strHdr + 24) : u32(strHdr + 16)
    }
  }

  const rawSections: Array<{ name: string; type: number; offset: number; size: number; link: number; entsize: number; addr: number }> = []
  if (shoff > 0 && shentsize >= 40 && shnum > 0) {
    for (let i = 0; i < Math.min(shnum, 256); i++) {
      const off = shoff + i * shentsize
      if (off + shentsize > buf.length) break
      const nameOff = u32(off)
      const shType = u32(off + 4)
      const addr = is64 ? u64(off + 16) : u32(off + 12)
      const offset = is64 ? u64(off + 24) : u32(off + 16)
      const size = is64 ? u64(off + 32) : u32(off + 20)
      const link = is64 ? u32(off + 40) : u32(off + 24)
      const entsize = is64 ? u64(off + 56) : u32(off + 36)
      const name = shstrOffset > 0 ? readCString(buf, shstrOffset + nameOff, 64) : `sec_${i}`
      rawSections.push({ name, type: shType, offset, size, link, entsize, addr })
      if (name && size > 0 && offset + size <= buf.length) {
        const slice = buf.subarray(offset, offset + Math.min(size, 512 * 1024))
        const entropy = computeByteEntropy(slice)
        sections.push({
          name,
          offset,
          size,
          virtualAddress: addr,
          entropy,
          highEntropy: entropy > HIGH_ENTROPY_THRESHOLD,
        })
      }
    }
  }

  const imports: string[] = []
  const dynSec = rawSections.find((s) => s.type === 6) // SHT_DYNAMIC
  if (dynSec && dynSec.offset + dynSec.size <= buf.length) {
    const step = is64 ? 16 : 8
    for (let off = dynSec.offset; off + step <= dynSec.offset + dynSec.size; off += step) {
      const tag = is64 ? u64(off) : u32(off)
      const val = is64 ? u64(off + 8) : u32(off + 4)
      if (tag === 0) break
      if (tag === 24 /* DT_BIND_NOW */) hasBindNow = true
      if (tag === 30 /* DT_FLAGS */ && (val & 0x8) !== 0) hasBindNow = true
      if (tag === 0x6ffffffb /* DT_FLAGS_1 */ && (val & 0x1) !== 0) hasBindNow = true
    }
  }

  // Extract dynamic symbol names (SHT_DYNSYM = 11)
  const dynsym = rawSections.find((s) => s.type === 11)
  const dynstr = dynsym && dynsym.link < rawSections.length ? rawSections[dynsym.link] : undefined
  if (dynsym && dynstr && dynsym.entsize >= 16) {
    for (let off = dynsym.offset; off + dynsym.entsize <= Math.min(buf.length, dynsym.offset + dynsym.size); off += dynsym.entsize) {
      const stName = u32(off)
      if (stName === 0) continue
      const sym = readCString(buf, dynstr.offset + stName, 96)
      if (sym && imports.length < 200) imports.push(sym)
    }
  }

  const canary = imports.some((s) => s.includes("__stack_chk_fail")) || buf.includes("__stack_chk_fail")
  return {
    bits: is64 ? 64 : 32,
    endian: le ? "LE" : "BE",
    arch: archMap[eMachine] ?? `machine_${eMachine}`,
    binaryType: typeMap[eType] ?? `type_${eType}`,
    entryPoint: `0x${entry.toString(16)}`,
    protections: {
      pie: eType === 3,
      nx,
      relro: hasRelro ? (hasBindNow ? "full" : "partial") : "none",
      canary,
    },
    sections,
    imports,
  }
}

function parsePe(buf: Buffer): {
  bits: 32 | 64
  endian: "LE"
  arch: string
  binaryType: string
  entryPoint: string
  protections: BinaryProtections
  sections: BinarySectionInfo[]
  imports: string[]
} {
  const peOffset = buf.readUInt32LE(0x3c)
  const machine = buf.readUInt16LE(peOffset + 4)
  const numSections = buf.readUInt16LE(peOffset + 6)
  const optSize = buf.readUInt16LE(peOffset + 20)
  const characteristics = buf.readUInt16LE(peOffset + 22)
  const optOffset = peOffset + 24
  const optMagic = optOffset + 2 <= buf.length ? buf.readUInt16LE(optOffset) : 0
  const is64 = optMagic === 0x20b
  const entry = optOffset + 20 <= buf.length ? buf.readUInt32LE(optOffset + 16) : 0
  const dllCharsOffset = optOffset + 70
  const dllChars = dllCharsOffset + 2 <= buf.length ? buf.readUInt16LE(dllCharsOffset) : 0

  const archMap: Record<number, string> = { 0x014c: "x86", 0x8664: "x86_64", 0xaa64: "aarch64", 0x01c0: "arm" }
  const sections: BinarySectionInfo[] = []
  const secTableOffset = optOffset + optSize

  for (let i = 0; i < Math.min(numSections, 128); i++) {
    const off = secTableOffset + i * 40
    if (off + 40 > buf.length) break
    const name = buf.subarray(off, off + 8).toString("utf8").replace(/\0+$/, "")
    const virtualAddress = buf.readUInt32LE(off + 12)
    const size = buf.readUInt32LE(off + 16)
    const rawPtr = buf.readUInt32LE(off + 20)
    const slice = rawPtr + size <= buf.length ? buf.subarray(rawPtr, rawPtr + Math.min(size, 512 * 1024)) : Buffer.alloc(0)
    const entropy = computeByteEntropy(slice)
    sections.push({
      name: name || `sec_${i}`,
      offset: rawPtr,
      size,
      virtualAddress,
      entropy,
      highEntropy: entropy > HIGH_ENTROPY_THRESHOLD,
    })
  }

  // Extract imported DLL names heuristically from ASCII strings if import table isn't fully mapped
  const dllMatches = buf.toString("latin1").match(/\b[A-Za-z0-9_-]{2,32}\.dll\b/gi) ?? []
  const imports = [...new Set(dllMatches)].slice(0, 80)

  return {
    bits: is64 ? 64 : 32,
    endian: "LE",
    arch: archMap[machine] ?? `pe_0x${machine.toString(16)}`,
    binaryType: (characteristics & 0x2000) !== 0 ? "DLL" : "EXE",
    entryPoint: `0x${entry.toString(16)}`,
    protections: {
      aslr: (dllChars & 0x0040) !== 0,
      dep: (dllChars & 0x0100) !== 0,
      cfg: (dllChars & 0x4000) !== 0,
    },
    sections,
    imports,
  }
}

function parseMachO(buf: Buffer): {
  bits: 32 | 64
  endian: "LE" | "BE"
  arch: string
  binaryType: string
  entryPoint: string | null
  protections: BinaryProtections
  sections: BinarySectionInfo[]
  imports: string[]
} {
  const magic = buf.readUInt32BE(0)
  if (magic === 0xcafebabe) {
    return {
      bits: 64,
      endian: "BE",
      arch: "universal/fat",
      binaryType: "FAT_MACHO",
      entryPoint: null,
      protections: {},
      sections: [],
      imports: [],
    }
  }
  const le = magic === 0xcffaedfe || magic === 0xcefaedfe
  const is64 = magic === 0xcffaedfe || magic === 0xfeedfacf
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o))
  const cputype = u32(4)
  const filetype = u32(12)
  const flags = u32(24)
  const archMap: Record<number, string> = { 0x01000007: "x86_64", 0x0100000c: "aarch64", 7: "x86", 12: "arm" }
  const typeMap: Record<number, string> = { 1: "OBJECT", 2: "EXECUTE", 6: "DYLIB", 8: "BUNDLE" }
  return {
    bits: is64 ? 64 : 32,
    endian: le ? "LE" : "BE",
    arch: archMap[cputype] ?? `cpu_0x${cputype.toString(16)}`,
    binaryType: typeMap[filetype] ?? `type_${filetype}`,
    entryPoint: null,
    protections: { pie: (flags & 0x200000) !== 0 },
    sections: [],
    imports: [],
  }
}

export function extractAndClassifyStrings(buf: Buffer, maxScanBytes = 2 * 1024 * 1024): ClassifiedStrings {
  const slice = buf.length > maxScanBytes ? buf.subarray(0, maxScanBytes) : buf
  const rawStrings = new Set<string>()

  // ASCII strings >= 5 chars
  let start = -1
  for (let i = 0; i < slice.length; i++) {
    const b = slice[i]!
    const printable = b >= 0x20 && b <= 0x7e
    if (printable) {
      if (start === -1) start = i
    } else if (start !== -1) {
      if (i - start >= 5) {
        rawStrings.add(slice.subarray(start, Math.min(i, start + 240)).toString("ascii"))
      }
      start = -1
    }
  }
  if (start !== -1 && slice.length - start >= 5) {
    rawStrings.add(slice.subarray(start, Math.min(slice.length, start + 240)).toString("ascii"))
  }

  // UTF-16LE strings >= 5 chars
  let u16Chars: string[] = []
  for (let i = 0; i + 1 < slice.length; i += 2) {
    const lo = slice[i]!
    const hi = slice[i + 1]!
    if (hi === 0 && lo >= 0x20 && lo <= 0x7e) {
      u16Chars.push(String.fromCharCode(lo))
    } else {
      if (u16Chars.length >= 5) rawStrings.add(u16Chars.join("").slice(0, 240))
      u16Chars = []
    }
  }
  if (u16Chars.length >= 5) rawStrings.add(u16Chars.join("").slice(0, 240))

  const urls: string[] = []
  const ips: string[] = []
  const paths: string[] = []
  const commands: string[] = []
  const secrets: string[] = []
  const flags: string[] = []
  const dangerousApis: string[] = []

  const URL_RE = /https?:\/\/[^\s"'<>]{4,}/i
  const IP_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|1?\d\d?)\b/
  const PATH_RE = /^(?:\/(?:etc|usr|var|tmp|home|bin|proc|sys|opt)\/|C:\\)/i
  const CMD_RE = /\b(?:\/bin\/sh|\/bin\/bash|cmd\.exe|powershell|curl\s+|wget\s+|nc\s+-e|chmod\s+\+x)\b/i
  const SECRET_RE = /(?:sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{30,}|AKIA[0-9A-Z]{16}|BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY)/
  const FLAG_RE = /\b(?:flag|CTF|HTB|THM|picoCTF)\{[^}]{3,120}\}/i

  for (const s of rawStrings) {
    const flagMatch = FLAG_RE.exec(s)
    if (flagMatch && flags.length < 20) flags.push(flagMatch[0])
    if (URL_RE.test(s) && urls.length < 30) urls.push(URL_RE.exec(s)![0])
    if (IP_RE.test(s) && ips.length < 30) ips.push(IP_RE.exec(s)![0])
    if (PATH_RE.test(s) && paths.length < 30) paths.push(s)
    if (CMD_RE.test(s) && commands.length < 20) commands.push(s)
    if (SECRET_RE.test(s) && secrets.length < 20) secrets.push(s.slice(0, 80))
    for (const api of DANGEROUS_APIS) {
      if (s === api || s.startsWith(`${api}@`) || s.endsWith(`_${api}`) || s.includes(` ${api} `)) {
        if (!dangerousApis.includes(api)) dangerousApis.push(api)
      }
    }
  }

  return {
    urls: [...new Set(urls)],
    ips: [...new Set(ips)],
    paths: [...new Set(paths)],
    commands: [...new Set(commands)],
    secrets: [...new Set(secrets)],
    flags: [...new Set(flags)],
    dangerousApis,
    totalExtracted: rawStrings.size,
  }
}

function detectPackers(buf: Buffer): readonly string[] {
  const found: string[] = []
  const checks: Array<[string, string]> = [
    ["UPX!", "UPX"],
    ["MEI01", "PyInstaller"],
    ["pyi-runtime-tmpdir", "PyInstaller"],
    ["Go build ID:", "Go"],
    ["go.buildid", "Go"],
    ["rustc/", "Rust"],
    ["Bun/", "Bun"],
    ["BSJB", ".NET"],
  ]
  for (const [needle, label] of checks) {
    if (buf.includes(needle) && !found.includes(label)) found.push(label)
  }
  return found
}

export function analyzeBinaryFile(
  filePath: string,
  options?: { readonly workspaceRoot?: string; readonly recordFindings?: boolean },
): RevAnalysisReport {
  const resolved = path.resolve(filePath)
  const buf = fs.readFileSync(resolved)
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex")

  let format: BinaryFormat = "Unknown"
  let bits: 32 | 64 | null = null
  let endian: "LE" | "BE" | null = null
  let arch = "unknown"
  let binaryType = "unknown"
  let entryPoint: string | null = null
  let protections: BinaryProtections = {}
  let sections: BinarySectionInfo[] = []
  let imports: string[] = []

  if (buf.length >= 64 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    format = "ELF"
    const parsed = parseElf(buf)
    bits = parsed.bits
    endian = parsed.endian
    arch = parsed.arch
    binaryType = parsed.binaryType
    entryPoint = parsed.entryPoint
    protections = parsed.protections
    sections = parsed.sections
    imports = parsed.imports
  } else if (buf.length >= 0x40 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOff = buf.readUInt32LE(0x3c)
    if (peOff + 24 < buf.length && buf[peOff] === 0x50 && buf[peOff + 1] === 0x45 && buf[peOff + 2] === 0 && buf[peOff + 3] === 0) {
      format = "PE"
      const parsed = parsePe(buf)
      bits = parsed.bits
      endian = parsed.endian
      arch = parsed.arch
      binaryType = parsed.binaryType
      entryPoint = parsed.entryPoint
      protections = parsed.protections
      sections = parsed.sections
      imports = parsed.imports
    }
  } else if (buf.length >= 28) {
    const m = buf.readUInt32BE(0)
    if (m === 0xfeedfacf || m === 0xcffaedfe || m === 0xfeedface || m === 0xcefaedfe || m === 0xcafebabe) {
      format = "Mach-O"
      const parsed = parseMachO(buf)
      bits = parsed.bits
      endian = parsed.endian
      arch = parsed.arch
      binaryType = parsed.binaryType
      entryPoint = parsed.entryPoint
      protections = parsed.protections
      sections = parsed.sections
      imports = parsed.imports
    }
  }

  const packers = detectPackers(buf)
  const strings = extractAndClassifyStrings(buf)
  const availableTools = detectReTools()

  const report: RevAnalysisReport = {
    filePath: resolved,
    sizeBytes: buf.length,
    sha256,
    format,
    bits,
    endian,
    arch,
    binaryType,
    entryPoint,
    protections,
    sections,
    imports,
    packers,
    strings,
    availableTools,
  }

  if (options?.recordFindings !== false && options?.workspaceRoot) {
    const findings: Finding[] = []
    const now = new Date().toISOString()
    const base = path.basename(resolved)
    const add = (ruleId: string, severity: Finding["severity"], title: string, snippet: string) => {
      findings.push({
        id: createFindingId(base, ruleId, snippet),
        ruleId,
        category: "binary-triage",
        severity,
        title,
        description: `Static binary triage (/rev) detected ${ruleId} in ${base}.`,
        recommendation: "Review compiler hardening flags (PIE/NX/RELRO/Canary/ASLR/DEP) and remove embedded secrets.",
        file: base,
        lineStart: 1,
        lineEnd: 1,
        snippet,
        source: "tool",
        status: "OPEN",
        createdAt: now,
        updatedAt: now,
      })
    }
    if (format === "ELF" && protections.nx === false) {
      add("REV_NO_NX", "HIGH", "ELF binary has executable stack (NX disabled)", base)
    }
    if (format === "ELF" && protections.pie === false) {
      add("REV_NO_PIE", "MEDIUM", "ELF binary compiled without PIE", base)
    }
    if (strings.secrets.length > 0) {
      add("REV_HARDCODED_SECRET", "HIGH", `Hardcoded secret/key material found in ${base}`, strings.secrets[0]!)
    }
    if (sections.some((s) => s.highEntropy)) {
      const high = sections.filter((s) => s.highEntropy).map((s) => `${s.name}(${s.entropy})`).join(", ")
      add("REV_HIGH_ENTROPY", "MEDIUM", `High-entropy (possibly packed/encrypted) section(s): ${high}`, high)
    }
    if (findings.length > 0) {
      try {
        mergeScanResults(options.workspaceRoot, [], findings, "tool")
        addAuditSessionNote("rev", `/rev ${base}: ${format} ${arch} (${findings.length} finding(s))`)
      } catch {
        // ignore persistence errors
      }
    }
  }

  return report
}

export function disassembleSymbol(
  filePath: string,
  symbol: string,
  maxLines = 80,
): { readonly ok: boolean; readonly output: string } {
  const resolved = path.resolve(filePath)
  const objdump = resolveBinaryPath("objdump")
  if (objdump) {
    const res = spawnSync(objdump, ["-d", `-M`, "intel", `--disassemble=${symbol}`, resolved], {
      encoding: "utf8",
      timeout: 10_000,
      shell: false,
    })
    if (res.status === 0 && res.stdout.trim()) {
      const lines = res.stdout.trim().split(/\r?\n/)
      const clipped = lines.slice(0, maxLines).join("\n")
      return { ok: true, output: lines.length > maxLines ? `${clipped}\n... [${lines.length - maxLines} more lines truncated]` : clipped }
    }
  }
  const r2 = resolveBinaryPath("r2") ?? resolveBinaryPath("radare2")
  if (r2) {
    const res = spawnSync(r2, ["-q", "-c", `aa; pdf @ sym.${symbol}`, resolved], {
      encoding: "utf8",
      timeout: 15_000,
      shell: false,
    })
    if (res.status === 0 && res.stdout.trim()) {
      const lines = res.stdout.trim().split(/\r?\n/).slice(0, maxLines)
      return { ok: true, output: lines.join("\n") }
    }
  }
  return { ok: false, output: `Could not disassemble '${symbol}' (requires objdump or radare2 on PATH).` }
}

export function formatRevReport(report: RevAnalysisReport, flags?: { readonly strings?: boolean; readonly sections?: boolean; readonly imports?: boolean }): string {
  const protParts: string[] = []
  if (report.protections.pie !== undefined) protParts.push(`PIE:${report.protections.pie ? "ON" : "OFF"}`)
  if (report.protections.nx !== undefined) protParts.push(`NX:${report.protections.nx ? "ON" : "OFF"}`)
  if (report.protections.relro !== undefined) protParts.push(`RELRO:${report.protections.relro.toUpperCase()}`)
  if (report.protections.canary !== undefined) protParts.push(`Canary:${report.protections.canary ? "ON" : "OFF"}`)
  if (report.protections.aslr !== undefined) protParts.push(`ASLR:${report.protections.aslr ? "ON" : "OFF"}`)
  if (report.protections.dep !== undefined) protParts.push(`DEP:${report.protections.dep ? "ON" : "OFF"}`)
  if (report.protections.cfg !== undefined) protParts.push(`CFG:${report.protections.cfg ? "ON" : "OFF"}`)

  const lines = [
    `MitsuCode /rev — ${path.basename(report.filePath)}`,
    `Format      : ${report.format} ${report.bits ?? "?"}-bit ${report.endian ?? ""} (${report.arch}, ${report.binaryType})`,
    `Size / SHA  : ${report.sizeBytes} bytes · ${report.sha256}`,
    ...(report.entryPoint ? [`Entry Point : ${report.entryPoint}`] : []),
    ...(protParts.length > 0 ? [`Protections : ${protParts.join(" · ")}`] : []),
    ...(report.packers.length > 0 ? [`Packers/RT  : ${report.packers.join(", ")}`] : []),
    `RE Tools    : ${report.availableTools.join(", ") || "native TS parser only"}`,
  ]

  if (flags?.sections !== false && report.sections.length > 0) {
    lines.push("", `Sections (${report.sections.length}):`)
    for (const s of report.sections.slice(0, 20)) {
      const warn = s.highEntropy ? " [HIGH ENTROPY / PACKED]" : ""
      lines.push(`  ${s.name.padEnd(18)} size=${String(s.size).padStart(8)}  entropy=${s.entropy.toFixed(2)}${warn}`)
    }
  }

  if (flags?.imports && report.imports.length > 0) {
    lines.push("", `Imports/Symbols (${report.imports.length}):`, `  ${report.imports.slice(0, 40).join(", ")}`)
  }

  if (flags?.strings || report.strings.flags.length > 0 || report.strings.dangerousApis.length > 0 || report.strings.secrets.length > 0) {
    lines.push("", `Interesting Strings (extracted ${report.strings.totalExtracted}):`)
    if (report.strings.flags.length > 0) lines.push(`  Flags   : ${report.strings.flags.slice(0, 5).join(", ")}`)
    if (report.strings.dangerousApis.length > 0) lines.push(`  Danger  : ${report.strings.dangerousApis.join(", ")}`)
    if (report.strings.urls.length > 0) lines.push(`  URLs    : ${report.strings.urls.slice(0, 8).join(", ")}`)
    if (report.strings.ips.length > 0) lines.push(`  IPs     : ${report.strings.ips.slice(0, 8).join(", ")}`)
    if (report.strings.secrets.length > 0) lines.push(`  Secrets : ${report.strings.secrets.length} potential secret string(s)`)
  }

  return lines.join("\n")
}
