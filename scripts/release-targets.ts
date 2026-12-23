export type ReleaseTargetId =
  | "linux-x64"
  | "linux-arm64"
  | "darwin-x64"
  | "darwin-arm64"
  | "windows-x64"

export interface ReleaseTargetSpec {
  readonly id: ReleaseTargetId
  readonly os: "linux" | "darwin" | "win32"
  readonly arch: "x64" | "arm64"
  readonly bunTarget:
    | "bun-linux-x64"
    | "bun-linux-arm64"
    | "bun-darwin-x64"
    | "bun-darwin-arm64"
    | "bun-windows-x64"
  readonly binaryName: "mitsucode" | "mitsucode.exe"
  readonly archiveExt: "tar.gz" | "zip"
}

export const RELEASE_TARGETS: readonly ReleaseTargetSpec[] = [
  {
    id: "linux-x64",
    os: "linux",
    arch: "x64",
    bunTarget: "bun-linux-x64",
    binaryName: "mitsucode",
    archiveExt: "tar.gz",
  },
  {
    id: "linux-arm64",
    os: "linux",
    arch: "arm64",
    bunTarget: "bun-linux-arm64",
    binaryName: "mitsucode",
    archiveExt: "tar.gz",
  },
  {
    id: "darwin-x64",
    os: "darwin",
    arch: "x64",
    bunTarget: "bun-darwin-x64",
    binaryName: "mitsucode",
    archiveExt: "tar.gz",
  },
  {
    id: "darwin-arm64",
    os: "darwin",
    arch: "arm64",
    bunTarget: "bun-darwin-arm64",
    binaryName: "mitsucode",
    archiveExt: "tar.gz",
  },
  {
    id: "windows-x64",
    os: "win32",
    arch: "x64",
    bunTarget: "bun-windows-x64",
    binaryName: "mitsucode.exe",
    archiveExt: "zip",
  },
] as const

export function archiveFileName(target: ReleaseTargetSpec): string {
  return `mitsucode-${target.id}.${target.archiveExt}`
}

export function resolveHostTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseTargetSpec {
  const normalizedArch = arch === "arm64" || arch === "aarch64" ? "arm64" : "x64"
  if (platform === "win32") {
    return RELEASE_TARGETS.find((t) => t.id === "windows-x64")!
  }
  const match = RELEASE_TARGETS.find((t) => t.os === platform && t.arch === normalizedArch)
  if (!match) {
    throw new Error(`Unsupported host platform/arch for MitsuCode release build: ${platform}/${arch}`)
  }
  return match
}

export function parseTargetsArg(
  raw: string | undefined,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ReleaseTargetSpec[] {
  const value = (raw ?? "current").trim().toLowerCase()
  if (!value || value === "current" || value === "host") {
    return [resolveHostTarget(platform, arch)]
  }
  if (value === "all") {
    return [...RELEASE_TARGETS]
  }
  const requested = value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
  const resolved: ReleaseTargetSpec[] = []
  for (const id of requested) {
    const spec = RELEASE_TARGETS.find((t) => t.id === id)
    if (!spec) {
      const valid = RELEASE_TARGETS.map((t) => t.id).join(", ")
      throw new Error(`Unknown release target "${id}". Expected one of: ${valid}, current, all`)
    }
    resolved.push(spec)
  }
  return resolved
}

export function formatSha256Line(hashHex: string, filename: string): string {
  return `${hashHex.toLowerCase()}  ${filename}`
}
