import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { addAuditSessionNote, recordAuditCredLeak, upsertAuditHost } from "./audit-state.js"
import { mergeScanResults } from "./findings-store.js"
import { resolveBinaryPath } from "./platform.js"
import { computeShannonEntropy, createFindingId, maskSecret, type Finding } from "./scanner.js"

export const DEFAULT_MAX_PCAP_PACKETS = 100_000

export type PcapFormat = "pcap" | "pcapng" | "unknown"

export interface PcapHostStat {
  readonly ip: string
  readonly packets: number
  readonly bytes: number
  readonly ports: readonly number[]
}

export interface PcapHttpRecord {
  readonly src: string
  readonly dst: string
  readonly method: string
  readonly path: string
  readonly host?: string
  readonly userAgent?: string
  readonly authKind?: "Basic" | "Bearer"
  readonly authDetail?: string
  readonly sensitiveParams: readonly string[]
}

export interface PcapDnsRecord {
  readonly query: string
  readonly qtype: number
  readonly suspiciousTunnel: boolean
  readonly entropy: number
}

export interface PcapTlsRecord {
  readonly src: string
  readonly dst: string
  readonly sni: string
  readonly tlsVersion: string
  readonly cipherSuiteCount: number
}

export interface PcapBeaconCandidate {
  readonly target: string
  readonly count: number
  readonly meanIntervalMs: number
  readonly stdDevMs: number
}

export interface PcapAnalysisReport {
  readonly filePath: string
  readonly format: PcapFormat
  readonly packetsParsed: number
  readonly truncated: boolean
  readonly hosts: readonly PcapHostStat[]
  readonly http: readonly PcapHttpRecord[]
  readonly dns: readonly PcapDnsRecord[]
  readonly tls: readonly PcapTlsRecord[]
  readonly credentials: readonly string[]
  readonly flags: readonly string[]
  readonly binaryArtifacts: readonly string[]
  readonly beacons: readonly PcapBeaconCandidate[]
  readonly tsharkAvailable: boolean
}

interface RawPacket {
  readonly tsMs: number
  readonly linkType: number
  readonly data: Buffer
}

function parsePcapPackets(buf: Buffer, maxPackets: number): { format: PcapFormat; packets: RawPacket[]; truncated: boolean } {
  if (buf.length < 24) return { format: "unknown", packets: [], truncated: false }
  const magicLE = buf.readUInt32LE(0)
  const magicBE = buf.readUInt32BE(0)

  // Classic PCAP
  const isPcapLE = magicLE === 0xa1b2c3d4 || magicLE === 0xa1b23c4d
  const isPcapBE = magicBE === 0xa1b2c3d4 || magicBE === 0xa1b23c4d
  if (isPcapLE || isPcapBE) {
    const le = isPcapLE
    const nano = (le ? magicLE : magicBE) === 0xa1b23c4d
    const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o))
    const linkType = u32(20)
    const packets: RawPacket[] = []
    let off = 24
    let truncated = false
    while (off + 16 <= buf.length) {
      if (packets.length >= maxPackets) {
        truncated = true
        break
      }
      const tsSec = u32(off)
      const tsFrac = u32(off + 4)
      const inclLen = u32(off + 8)
      off += 16
      if (inclLen === 0 || off + inclLen > buf.length) break
      const tsMs = tsSec * 1000 + (nano ? tsFrac / 1_000_000 : tsFrac / 1_000)
      packets.push({ tsMs, linkType, data: buf.subarray(off, off + inclLen) })
      off += inclLen
    }
    return { format: "pcap", packets, truncated }
  }

  // PCAPNG (Section Header Block 0x0a0d0d0a)
  if (magicLE === 0x0a0d0d0a || magicBE === 0x0a0d0d0a) {
    const packets: RawPacket[] = []
    const ifaceLinkTypes: number[] = []
    let off = 0
    let truncated = false
    let ngLe = true
    const ngU32 = (o: number) => (ngLe ? buf.readUInt32LE(o) : buf.readUInt32BE(o))
    const ngU16 = (o: number) => (ngLe ? buf.readUInt16LE(o) : buf.readUInt16BE(o))
    while (off + 12 <= buf.length) {
      const rawTypeLE = buf.readUInt32LE(off)
      if (rawTypeLE === 0x0a0d0d0a && off + 12 <= buf.length) {
        const bom = buf.readUInt32LE(off + 8)
        ngLe = bom === 0x1a2b3c4d
      }
      const blockType = ngU32(off)
      const blockLen = ngU32(off + 4)
      if (blockLen < 12 || off + blockLen > buf.length) break

      if (blockType === 0x00000001 && blockLen >= 20) {
        // Interface Description Block
        ifaceLinkTypes.push(ngU16(off + 8))
      } else if (blockType === 0x00000006 && blockLen >= 32) {
        // Enhanced Packet Block
        if (packets.length >= maxPackets) {
          truncated = true
          break
        }
        const ifaceId = ngU32(off + 8)
        const tsHigh = ngU32(off + 12)
        const tsLow = ngU32(off + 16)
        const capLen = ngU32(off + 20)
        const dataOff = off + 28
        if (capLen > 0 && dataOff + capLen <= off + blockLen) {
          const tsMicros = tsHigh * 4294967296 + tsLow
          packets.push({
            tsMs: tsMicros / 1000,
            linkType: ifaceLinkTypes[ifaceId] ?? 1,
            data: buf.subarray(dataOff, dataOff + capLen),
          })
        }
      }
      off += blockLen
    }
    return { format: "pcapng", packets, truncated }
  }

  return { format: "unknown", packets: [], truncated: false }
}

function formatIpv4(buf: Buffer, off: number): string {
  return `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`
}

function formatIpv6(buf: Buffer, off: number): string {
  const parts: string[] = []
  for (let i = 0; i < 16; i += 2) {
    parts.push(buf.readUInt16BE(off + i).toString(16))
  }
  return parts.join(":")
}

function decodeDnsName(buf: Buffer, startOff: number): { name: string; nextOff: number } {
  const labels: string[] = []
  const visited = new Set<number>()
  let off = startOff
  let jumped = false
  let nextOff = startOff
  let steps = 0

  while (off < buf.length && steps++ < 64) {
    if (visited.has(off)) break
    visited.add(off)
    const len = buf[off]!
    if (len === 0) {
      if (!jumped) nextOff = off + 1
      break
    }
    if ((len & 0xc0) === 0xc0) {
      if (off + 1 >= buf.length) break
      const ptr = ((len & 0x3f) << 8) | buf[off + 1]!
      if (ptr >= buf.length || visited.has(ptr)) break
      if (!jumped) nextOff = off + 2
      jumped = true
      off = ptr
      continue
    }
    off++
    if (off + len > buf.length) break
    labels.push(buf.subarray(off, off + len).toString("ascii"))
    off += len
    if (!jumped) nextOff = off
  }
  return { name: labels.join("."), nextOff }
}

function parseDnsPayload(payload: Buffer): PcapDnsRecord | null {
  if (payload.length < 16) return null
  const qdcount = payload.readUInt16BE(4)
  if (qdcount === 0) return null
  const { name, nextOff } = decodeDnsName(payload, 12)
  if (!name || nextOff + 4 > payload.length) return null
  const qtype = payload.readUInt16BE(nextOff)
  const firstLabel = name.split(".")[0] ?? ""
  const entropy = Number(computeShannonEntropy(firstLabel).toFixed(2))
  const suspiciousTunnel = firstLabel.length >= 28 && entropy >= 3.8
  return { query: name, qtype, suspiciousTunnel, entropy }
}

function parseTlsClientHello(payload: Buffer): { sni: string; tlsVersion: string; cipherSuiteCount: number } | null {
  // TLS Record Header: type=0x16 (Handshake), version=0x0301..0x0304
  if (payload.length < 44 || payload[0] !== 0x16 || payload[1] !== 0x03) return null
  if (payload[5] !== 0x01) return null // ClientHello
  const verMajor = payload[9]!
  const verMinor = payload[10]!
  const tlsVersion = verMajor === 3 ? `TLS 1.${Math.max(0, verMinor - 1)}` : `${verMajor}.${verMinor}`
  let off = 43 // after record(5) + hs(4) + ver(2) + random(32)
  if (off >= payload.length) return null
  const sessionIdLen = payload[off]!
  off += 1 + sessionIdLen
  if (off + 2 > payload.length) return null
  const cipherLen = payload.readUInt16BE(off)
  const cipherSuiteCount = Math.floor(cipherLen / 2)
  off += 2 + cipherLen
  if (off + 1 > payload.length) return null
  const compLen = payload[off]!
  off += 1 + compLen
  if (off + 2 > payload.length) return null
  const extTotalLen = payload.readUInt16BE(off)
  off += 2
  const extEnd = Math.min(payload.length, off + extTotalLen)

  while (off + 4 <= extEnd) {
    const extType = payload.readUInt16BE(off)
    const extLen = payload.readUInt16BE(off + 2)
    off += 4
    if (off + extLen > extEnd) break
    if (extType === 0x0000 && extLen >= 5) {
      // server_name extension
      const nameType = payload[off + 2]
      const nameLen = payload.readUInt16BE(off + 3)
      if (nameType === 0 && off + 5 + nameLen <= extEnd) {
        const sni = payload.subarray(off + 5, off + 5 + nameLen).toString("ascii")
        if (sni) return { sni, tlsVersion, cipherSuiteCount }
      }
    }
    off += extLen
  }
  return null
}

function parseHttpPayload(src: string, dst: string, payload: Buffer): { http?: PcapHttpRecord; creds: string[] } {
  const text = payload.toString("latin1")
  const m = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\S+)\s+HTTP\/1\.[01]\r?\n/i.exec(text)
  if (!m) return { creds: [] }
  const method = m[1]!.toUpperCase()
  const reqPath = m[2]!
  const [headerPart = "", bodyPart = ""] = text.split(/\r?\n\r?\n/, 2)
  const headers: Record<string, string> = {}
  for (const line of headerPart.split(/\r?\n/).slice(1)) {
    const idx = line.indexOf(":")
    if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
  }

  const creds: string[] = []
  let authKind: "Basic" | "Bearer" | undefined
  let authDetail: string | undefined
  const auth = headers["authorization"]
  if (auth) {
    if (/^Basic\s+/i.test(auth)) {
      authKind = "Basic"
      const b64 = auth.replace(/^Basic\s+/i, "").trim()
      const decoded = Buffer.from(b64, "base64").toString("utf8")
      authDetail = maskSecret(decoded)
      creds.push(`HTTP Basic (${headers["host"] ?? dst}): ${decoded}`)
    } else if (/^Bearer\s+/i.test(auth)) {
      authKind = "Bearer"
      const tok = auth.replace(/^Bearer\s+/i, "").trim()
      const isJwt = tok.split(".").length === 3
      authDetail = isJwt ? `JWT (${tok.slice(0, 16)}...)` : maskSecret(tok)
      creds.push(`HTTP Bearer${isJwt ? " JWT" : ""} (${headers["host"] ?? dst}): ${tok.slice(0, 24)}...`)
    }
  }

  const sensitiveParams: string[] = []
  const paramSource = `${reqPath}&${bodyPart}`
  const paramMatches = paramSource.matchAll(/(?:^|[?&])(password|pass|passwd|token|api_?key|secret)=([^&\s]+)/gi)
  for (const pm of paramMatches) {
    sensitiveParams.push(`${pm[1]}=${pm[2]}`)
    creds.push(`HTTP param (${headers["host"] ?? dst}): ${pm[1]}=${pm[2]}`)
  }

  return {
    http: {
      src,
      dst,
      method,
      path: reqPath,
      host: headers["host"],
      userAgent: headers["user-agent"],
      authKind,
      authDetail,
      sensitiveParams,
    },
    creds,
  }
}

export function analyzePcapFile(
  filePath: string,
  options?: {
    readonly maxPackets?: number
    readonly exportState?: boolean
    readonly workspaceRoot?: string
  },
): PcapAnalysisReport {
  const resolved = path.resolve(filePath)
  if (!fs.existsSync(resolved)) {
    throw new Error(`PCAP file not found: ${resolved}`)
  }
  const buf = fs.readFileSync(resolved)
  const maxPackets = options?.maxPackets ?? DEFAULT_MAX_PCAP_PACKETS
  const { format, packets, truncated } = parsePcapPackets(buf, maxPackets)

  const hostMap = new Map<string, { packets: number; bytes: number; ports: Set<number> }>()
  const targetTimestamps = new Map<string, number[]>()
  const httpRecords: PcapHttpRecord[] = []
  const dnsRecords: PcapDnsRecord[] = []
  const tlsRecords: PcapTlsRecord[] = []
  const creds = new Set<string>()
  const flags = new Set<string>()
  const binaryArtifacts = new Set<string>()

  const touchHost = (ip: string, bytes: number, port?: number) => {
    let rec = hostMap.get(ip)
    if (!rec) {
      rec = { packets: 0, bytes: 0, ports: new Set() }
      hostMap.set(ip, rec)
    }
    rec.packets++
    rec.bytes += bytes
    if (port && port > 0 && port < 65536) rec.ports.add(port)
  }

  const FLAG_RE = /\b(?:flag|CTF|HTB|THM|picoCTF)\{[^}]{3,120}\}/gi

  for (const pkt of packets) {
    const d = pkt.data
    let ipOff = -1
    let ipVer = 0

    if (pkt.linkType === 1 && d.length >= 14) {
      let etherType = d.readUInt16BE(12)
      let ethHdrLen = 14
      // Handle 802.1Q VLAN tag(s)
      while (etherType === 0x8100 && d.length >= ethHdrLen + 4) {
        etherType = d.readUInt16BE(ethHdrLen + 2)
        ethHdrLen += 4
      }
      if (etherType === 0x0800) { ipOff = ethHdrLen; ipVer = 4 }
      else if (etherType === 0x86dd) { ipOff = ethHdrLen; ipVer = 6 }
    } else if (pkt.linkType === 113 && d.length >= 16) {
      const proto = d.readUInt16BE(14)
      if (proto === 0x0800) { ipOff = 16; ipVer = 4 }
      else if (proto === 0x86dd) { ipOff = 16; ipVer = 6 }
    } else if (pkt.linkType === 101 && d.length >= 20) {
      ipOff = 0
      ipVer = (d[0]! >> 4) & 0xf
    }

    if (ipOff < 0) continue

    let srcIp = ""
    let dstIp = ""
    let l4Proto = 0
    let l4Off = -1

    if (ipVer === 4 && ipOff + 20 <= d.length) {
      const ihl = (d[ipOff]! & 0x0f) * 4
      if (ihl < 20 || ipOff + ihl > d.length) continue
      l4Proto = d[ipOff + 9]!
      srcIp = formatIpv4(d, ipOff + 12)
      dstIp = formatIpv4(d, ipOff + 16)
      l4Off = ipOff + ihl
    } else if (ipVer === 6 && ipOff + 40 <= d.length) {
      l4Proto = d[ipOff + 6]!
      srcIp = formatIpv6(d, ipOff + 8)
      dstIp = formatIpv6(d, ipOff + 24)
      l4Off = ipOff + 40
    } else {
      continue
    }

    let srcPort = 0
    let dstPort = 0
    let payload: Buffer = Buffer.alloc(0)

    if (l4Proto === 6 && l4Off + 20 <= d.length) {
      // TCP
      srcPort = d.readUInt16BE(l4Off)
      dstPort = d.readUInt16BE(l4Off + 2)
      const dataOff = ((d[l4Off + 12]! >> 4) & 0x0f) * 4
      if (dataOff >= 20 && l4Off + dataOff <= d.length) {
        payload = d.subarray(l4Off + dataOff)
      }
    } else if (l4Proto === 17 && l4Off + 8 <= d.length) {
      // UDP
      srcPort = d.readUInt16BE(l4Off)
      dstPort = d.readUInt16BE(l4Off + 2)
      payload = d.subarray(l4Off + 8)
    }

    touchHost(srcIp, d.length, srcPort)
    touchHost(dstIp, d.length, dstPort)

    // Track timestamps for beaconing detection
    if (dstPort > 0) {
      const key = `${dstIp}:${dstPort}`
      const arr = targetTimestamps.get(key) ?? []
      arr.push(pkt.tsMs)
      targetTimestamps.set(key, arr)
    }

    if (payload.length === 0) continue

    // DNS (UDP/TCP 53)
    if (srcPort === 53 || dstPort === 53) {
      const dnsBuf = l4Proto === 6 && payload.length > 2 ? payload.subarray(2) : payload
      const dns = parseDnsPayload(dnsBuf)
      if (dns && dnsRecords.length < 300) dnsRecords.push(dns)
    }

    // TLS ClientHello SNI
    const tls = parseTlsClientHello(payload)
    if (tls && tlsRecords.length < 200) {
      tlsRecords.push({ src: srcIp, dst: `${dstIp}:${dstPort}`, ...tls })
    }

    // HTTP parsing
    const httpRes = parseHttpPayload(srcIp, `${dstIp}:${dstPort}`, payload)
    if (httpRes.http && httpRecords.length < 200) httpRecords.push(httpRes.http)
    for (const c of httpRes.creds) creds.add(c)

    // Cleartext FTP / SMTP / Telnet creds
    const ascii = payload.toString("latin1")
    const ftpMatch = /^(?:USER|PASS)\s+(\S+)/im.exec(ascii)
    if (ftpMatch && (dstPort === 21 || dstPort === 23 || dstPort === 25)) {
      creds.add(`Cleartext (${dstIp}:${dstPort}): ${ftpMatch[0].trim()}`)
    }

    // CTF flags
    for (const fm of ascii.matchAll(FLAG_RE)) {
      flags.add(fm[0])
    }

    // Embedded executable signatures (ELF / PE)
    if (payload.includes(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
      binaryArtifacts.add(`ELF binary signature in stream ${srcIp} -> ${dstIp}:${dstPort}`)
    }
    if (payload.length >= 64 && payload.includes("MZ") && payload.includes("PE\0\0")) {
      binaryArtifacts.add(`PE/COFF executable signature in stream ${srcIp} -> ${dstIp}:${dstPort}`)
    }
  }

  // C2 Beaconing detection: >= 5 packets to same IP:port with regular interval (low jitter CV < 0.2)
  const beacons: PcapBeaconCandidate[] = []
  for (const [target, times] of targetTimestamps) {
    if (times.length < 5) continue
    const sorted = [...times].sort((a, b) => a - b)
    const intervals: number[] = []
    for (let i = 1; i < sorted.length; i++) {
      const diff = sorted[i]! - sorted[i - 1]!
      if (diff >= 100) intervals.push(diff)
    }
    if (intervals.length < 4) continue
    const mean = intervals.reduce((a, b) => a + b, 0) / intervals.length
    if (mean < 500) continue
    const variance = intervals.reduce((acc, x) => acc + (x - mean) ** 2, 0) / intervals.length
    const stdDev = Math.sqrt(variance)
    if (stdDev / mean <= 0.2) {
      beacons.push({
        target,
        count: times.length,
        meanIntervalMs: Math.round(mean),
        stdDevMs: Math.round(stdDev),
      })
    }
  }

  const hosts: PcapHostStat[] = [...hostMap.entries()]
    .map(([ip, st]) => ({ ip, packets: st.packets, bytes: st.bytes, ports: [...st.ports].sort((a, b) => a - b).slice(0, 20) }))
    .sort((a, b) => b.bytes - a.bytes)

  const report: PcapAnalysisReport = {
    filePath: resolved,
    format,
    packetsParsed: packets.length,
    truncated,
    hosts,
    http: httpRecords,
    dns: dnsRecords,
    tls: tlsRecords,
    credentials: [...creds],
    flags: [...flags],
    binaryArtifacts: [...binaryArtifacts],
    beacons,
    tsharkAvailable: Boolean(resolveBinaryPath("tshark")),
  }

  if (options?.exportState) {
    const ws = path.resolve(options.workspaceRoot ?? process.cwd())
    const now = new Date().toISOString()
    const findings: Finding[] = []
    try {
      for (const h of hosts.slice(0, 20)) {
        upsertAuditHost({ host: h.ip, ip: h.ip })
      }
      for (const c of report.credentials.slice(0, 20)) {
        recordAuditCredLeak({ type: "token", rawValue: c, source: `pcap:${path.basename(resolved)}` })
        findings.push({
          id: createFindingId(path.basename(resolved), "PCAP_CLEARTEXT_CRED", c),
          ruleId: "PCAP_CLEARTEXT_CRED",
          category: "network",
          severity: "HIGH",
          title: `[PCAP] Cleartext credential/token captured`,
          description: maskSecret(c),
          recommendation: "Enforce TLS/HTTPS and rotate exposed credentials immediately.",
          file: path.basename(resolved),
          lineStart: 1,
          lineEnd: 1,
          snippet: maskSecret(c).slice(0, 180),
          source: "tool",
          status: "OPEN",
          createdAt: now,
          updatedAt: now,
        })
      }
      for (const b of beacons) {
        findings.push({
          id: createFindingId(path.basename(resolved), "PCAP_BEACON", b.target),
          ruleId: "PCAP_BEACON",
          category: "network",
          severity: "MEDIUM",
          title: `[PCAP] Periodic C2-like beacon detected to ${b.target}`,
          description: `${b.count} packets, mean interval ${b.meanIntervalMs}ms (jitter ±${b.stdDevMs}ms).`,
          recommendation: "Investigate outbound host and process generating periodic traffic.",
          file: path.basename(resolved),
          lineStart: 1,
          lineEnd: 1,
          snippet: `${b.target} (${b.count} pkts, ${b.meanIntervalMs}ms ±${b.stdDevMs}ms)`,
          source: "tool",
          status: "OPEN",
          createdAt: now,
          updatedAt: now,
        })
      }
      for (const d of dnsRecords.filter((x) => x.suspiciousTunnel).slice(0, 10)) {
        findings.push({
          id: createFindingId(path.basename(resolved), "PCAP_DNS_TUNNEL", d.query),
          ruleId: "PCAP_DNS_TUNNEL",
          category: "network",
          severity: "MEDIUM",
          title: `[PCAP] Suspicious high-entropy DNS query (possible tunneling)`,
          description: `Query: ${d.query} (entropy=${d.entropy})`,
          recommendation: "Inspect DNS egress and block unauthorized DNS tunneling domains.",
          file: path.basename(resolved),
          lineStart: 1,
          lineEnd: 1,
          snippet: d.query.slice(0, 180),
          source: "tool",
          status: "OPEN",
          createdAt: now,
          updatedAt: now,
        })
      }
      if (findings.length > 0) mergeScanResults(ws, [], findings, "tool")
      addAuditSessionNote("pcap", `/pcap ${path.basename(resolved)}: ${packets.length} pkts, ${hosts.length} hosts, ${report.credentials.length} creds, ${beacons.length} beacons`)
    } catch {
      // ignore persistence errors
    }
  }

  return report
}

export function runTsharkFilter(filePath: string, displayFilter: string, maxLines = 60): { readonly ok: boolean; readonly output: string } {
  const tshark = resolveBinaryPath("tshark")
  if (!tshark) {
    return { ok: false, output: "`tshark` is not installed on PATH. Native 0-token /pcap parser works without it." }
  }
  const res = spawnSync(tshark, ["-r", path.resolve(filePath), "-Y", displayFilter, "-c", String(maxLines)], {
    encoding: "utf8",
    timeout: 15_000,
    shell: false,
  })
  if (res.status !== 0) {
    return { ok: false, output: `tshark error: ${(res.stderr || res.stdout).trim().slice(0, 300)}` }
  }
  return { ok: true, output: res.stdout.trim() || "(no matching packets)" }
}

export type PcapReportSection = "http" | "dns" | "tls" | "creds" | "beacons" | "hosts"

export function formatPcapReport(report: PcapAnalysisReport, sections?: readonly PcapReportSection[]): string {
  const showAll = !sections || sections.length === 0
  const has = (s: PcapReportSection) => showAll || sections.includes(s)
  const lines = [
    `MitsuCode /pcap — ${path.basename(report.filePath)} (${report.format.toUpperCase()})`,
    `Packets : ${report.packetsParsed}${report.truncated ? " (truncated)" : ""} · Hosts: ${report.hosts.length} · HTTP: ${report.http.length} · DNS: ${report.dns.length} · TLS SNI: ${report.tls.length}`,
    `Alerts  : Creds=${report.credentials.length} · Beacons=${report.beacons.length} · Flags=${report.flags.length} · Binaries=${report.binaryArtifacts.length}`,
  ]
  if (has("hosts") && !showAll && report.hosts.length > 0) {
    lines.push("Hosts   :")
    for (const h of report.hosts.slice(0, 10)) {
      lines.push(`  - ${h.ip} (${h.packets} pkts, ${h.bytes}B, ports: ${h.ports.slice(0, 6).join(",") || "-"})`)
    }
  }
  if (has("http") && !showAll && report.http.length > 0) {
    lines.push("HTTP    :")
    for (const h of report.http.slice(0, 10)) {
      lines.push(`  - ${h.method} ${h.host ?? h.dst}${h.path}${h.authKind ? ` [${h.authKind}]` : ""}`)
    }
  }
  if (has("dns") && !showAll && report.dns.length > 0) {
    lines.push("DNS     :")
    for (const d of report.dns.slice(0, 12)) {
      lines.push(`  - ${d.query} (qtype=${d.qtype}${d.suspiciousTunnel ? `, TUNNEL entropy=${d.entropy}` : ""})`)
    }
  }
  if (has("tls") && report.tls.length > 0) {
    lines.push(`TLS SNI : ${[...new Set(report.tls.map((t) => t.sni))].slice(0, 10).join(", ")}`)
  }
  if (has("creds") && !showAll && report.credentials.length > 0) {
    lines.push("Creds   :")
    for (const c of report.credentials.slice(0, 10)) {
      lines.push(`  - ${maskSecret(c)}`)
    }
  }
  if (has("beacons") && report.beacons.length > 0) {
    lines.push(`Beacons : ${report.beacons.map((b) => `${b.target} (${b.meanIntervalMs}ms ±${b.stdDevMs}ms)`).join(", ")}`)
  }
  if (showAll && report.flags.length > 0) {
    lines.push(`Flags   : ${report.flags.join(", ")}`)
  }
  return lines.join("\n")
}
