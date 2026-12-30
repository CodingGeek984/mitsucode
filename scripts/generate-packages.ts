#!/usr/bin/env bun

import fs from "node:fs"
import path from "node:path"

export interface GeneratePackagesOptions {
  readonly version: string
  readonly repo: string
  readonly checksumsPath: string
  readonly outDir: string
}

export interface ReleaseChecksums {
  readonly linuxX64: string
  readonly linuxArm64: string
  readonly darwinX64: string
  readonly darwinArm64: string
  readonly windowsX64: string
}

export interface GeneratedPackageFiles {
  readonly scoopPath: string
  readonly homebrewPath: string
  readonly pkgbuildPath: string
  readonly srcinfoPath: string
}

const DESCRIPTION =
  "Local terminal AI agent for Hyper-Dev vibe-coding and built-in AppSec/Red-Team auditing"

const REQUIRED_ARCHIVES = {
  linuxX64: "mitsucode-linux-x64.tar.gz",
  linuxArm64: "mitsucode-linux-arm64.tar.gz",
  darwinX64: "mitsucode-darwin-x64.tar.gz",
  darwinArm64: "mitsucode-darwin-arm64.tar.gz",
  windowsX64: "mitsucode-windows-x64.zip",
} as const

export function normalizeVersion(raw: string): string {
  const cleaned = raw.trim().replace(/^v/i, "")
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(cleaned)) {
    throw new Error(`Invalid semver version: "${raw}"`)
  }
  return cleaned
}

export function normalizeRepo(raw: string): string {
  const cleaned = raw.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "")
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    throw new Error(`Invalid GitHub repo slug (expected owner/repo): "${raw}"`)
  }
  return cleaned
}

export function parseChecksums(content: string): ReleaseChecksums {
  const byFile = new Map<string, string>()

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (!match) continue
    const hash = match[1]!.toLowerCase()
    const fileName = path.basename(match[2]!.trim())
    byFile.set(fileName, hash)
  }

  const missing: string[] = []
  for (const archive of Object.values(REQUIRED_ARCHIVES)) {
    if (!byFile.has(archive)) missing.push(archive)
  }
  if (missing.length > 0) {
    throw new Error(`Missing SHA-256 checksums for required release archive(s): ${missing.join(", ")}`)
  }

  return {
    linuxX64: byFile.get(REQUIRED_ARCHIVES.linuxX64)!,
    linuxArm64: byFile.get(REQUIRED_ARCHIVES.linuxArm64)!,
    darwinX64: byFile.get(REQUIRED_ARCHIVES.darwinX64)!,
    darwinArm64: byFile.get(REQUIRED_ARCHIVES.darwinArm64)!,
    windowsX64: byFile.get(REQUIRED_ARCHIVES.windowsX64)!,
  }
}

export function generateScoopManifest(version: string, repo: string, checksums: ReleaseChecksums): string {
  const homepage = `https://github.com/${repo}`
  const manifest = {
    version,
    description: DESCRIPTION,
    homepage,
    license: "MIT",
    architecture: {
      "64bit": {
        url: `${homepage}/releases/download/v${version}/${REQUIRED_ARCHIVES.windowsX64}`,
        hash: checksums.windowsX64,
      },
    },
    bin: "mitsucode.exe",
    checkver: {
      github: homepage,
    },
    autoupdate: {
      architecture: {
        "64bit": {
          url: `${homepage}/releases/download/v$version/${REQUIRED_ARCHIVES.windowsX64}`,
        },
      },
      hash: {
        url: "$baseurl/checksums.txt",
        regex: "$sha256\\s+\\*?$basename",
      },
    },
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

export function generateHomebrewFormula(version: string, repo: string, checksums: ReleaseChecksums): string {
  const homepage = `https://github.com/${repo}`
  return `class Mitsucode < Formula
  desc "${DESCRIPTION}"
  homepage "${homepage}"
  version "${version}"
  license "MIT"

  on_macos do
    on_arm do
      url "${homepage}/releases/download/v#{version}/${REQUIRED_ARCHIVES.darwinArm64}"
      sha256 "${checksums.darwinArm64}"
    end

    on_intel do
      url "${homepage}/releases/download/v#{version}/${REQUIRED_ARCHIVES.darwinX64}"
      sha256 "${checksums.darwinX64}"
    end
  end

  on_linux do
    on_arm do
      url "${homepage}/releases/download/v#{version}/${REQUIRED_ARCHIVES.linuxArm64}"
      sha256 "${checksums.linuxArm64}"
    end

    on_intel do
      url "${homepage}/releases/download/v#{version}/${REQUIRED_ARCHIVES.linuxX64}"
      sha256 "${checksums.linuxX64}"
    end
  end

  def install
    bin.install "mitsucode"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/mitsucode --version")
  end
end
`
}

export function generateArchPkgbuild(version: string, repo: string, checksums: ReleaseChecksums): string {
  const homepage = `https://github.com/${repo}`
  return `# Maintainer: MitsuCode Maintainers <${homepage}>
pkgname=mitsucode-bin
pkgver=${version}
pkgrel=1
pkgdesc="${DESCRIPTION}"
arch=('x86_64' 'aarch64')
url="${homepage}"
license=('MIT')
provides=('mitsucode')
conflicts=('mitsucode')
options=('!strip')
source=("LICENSE-\${pkgver}::https://raw.githubusercontent.com/${repo}/v\${pkgver}/LICENSE")
sha256sums=('SKIP')
source_x86_64=("mitsucode-linux-x64-\${pkgver}.tar.gz::${homepage}/releases/download/v\${pkgver}/${REQUIRED_ARCHIVES.linuxX64}")
sha256sums_x86_64=('${checksums.linuxX64}')
source_aarch64=("mitsucode-linux-arm64-\${pkgver}.tar.gz::${homepage}/releases/download/v\${pkgver}/${REQUIRED_ARCHIVES.linuxArm64}")
sha256sums_aarch64=('${checksums.linuxArm64}')

package() {
  install -Dm755 "\${srcdir}/mitsucode" "\${pkgdir}/usr/bin/mitsucode"
  install -Dm644 "\${srcdir}/LICENSE-\${pkgver}" "\${pkgdir}/usr/share/licenses/\${pkgname}/LICENSE"
}
`
}

export function generateArchSrcinfo(version: string, repo: string, checksums: ReleaseChecksums): string {
  const homepage = `https://github.com/${repo}`
  return `pkgbase = mitsucode-bin
\tpkgdesc = ${DESCRIPTION}
\tpkgver = ${version}
\tpkgrel = 1
\turl = ${homepage}
\tarch = x86_64
\tarch = aarch64
\tlicense = MIT
\tprovides = mitsucode
\tconflicts = mitsucode
\toptions = !strip
\tsource = LICENSE-${version}::https://raw.githubusercontent.com/${repo}/v${version}/LICENSE
\tsha256sums = SKIP
\tsource_x86_64 = mitsucode-linux-x64-${version}.tar.gz::${homepage}/releases/download/v${version}/${REQUIRED_ARCHIVES.linuxX64}
\tsha256sums_x86_64 = ${checksums.linuxX64}
\tsource_aarch64 = mitsucode-linux-arm64-${version}.tar.gz::${homepage}/releases/download/v${version}/${REQUIRED_ARCHIVES.linuxArm64}
\tsha256sums_aarch64 = ${checksums.linuxArm64}

pkgname = mitsucode-bin
`
}

export function generateAllPackages(options: GeneratePackagesOptions): GeneratedPackageFiles {
  const version = normalizeVersion(options.version)
  const repo = normalizeRepo(options.repo)
  const checksumsRaw = fs.readFileSync(options.checksumsPath, "utf8")
  const checksums = parseChecksums(checksumsRaw)

  fs.mkdirSync(options.outDir, { recursive: true })

  const scoopPath = path.join(options.outDir, "mitsucode.json")
  const homebrewPath = path.join(options.outDir, "mitsucode.rb")
  const pkgbuildPath = path.join(options.outDir, "PKGBUILD")
  const srcinfoPath = path.join(options.outDir, ".SRCINFO")

  fs.writeFileSync(scoopPath, generateScoopManifest(version, repo, checksums), "utf8")
  fs.writeFileSync(homebrewPath, generateHomebrewFormula(version, repo, checksums), "utf8")
  fs.writeFileSync(pkgbuildPath, generateArchPkgbuild(version, repo, checksums), "utf8")
  fs.writeFileSync(srcinfoPath, generateArchSrcinfo(version, repo, checksums), "utf8")

  return {
    scoopPath,
    homebrewPath,
    pkgbuildPath,
    srcinfoPath,
  }
}

function parseCliArgs(argv: readonly string[]): GeneratePackagesOptions {
  const readFlag = (name: string): string | undefined => {
    const prefix = `--${name}=`
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!
      if (arg.startsWith(prefix)) return arg.slice(prefix.length)
      if (arg === `--${name}` && i + 1 < argv.length) return argv[i + 1]
    }
    return undefined
  }

  if (argv.includes("-h") || argv.includes("--help")) {
    console.log(
      "Usage: bun scripts/generate-packages.ts --version <1.1.0> --repo <owner/repo> --checksums <path/to/checksums.txt> --out <dir>",
    )
    process.exit(0)
  }

  const version = readFlag("version")
  const repo = readFlag("repo")
  const checksumsPath = readFlag("checksums")
  const outDir = readFlag("out")

  const missing = [
    !version && "--version",
    !repo && "--repo",
    !checksumsPath && "--checksums",
    !outDir && "--out",
  ].filter(Boolean)

  if (missing.length > 0) {
    throw new Error(`Missing required argument(s): ${missing.join(", ")}`)
  }

  return {
    version: version!,
    repo: repo!,
    checksumsPath: path.resolve(checksumsPath!),
    outDir: path.resolve(outDir!),
  }
}

if (import.meta.main) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    const files = generateAllPackages(opts)
    console.log("[generate-packages] Generated package manifests:")
    console.log(`  Scoop    : ${files.scoopPath}`)
    console.log(`  Homebrew : ${files.homebrewPath}`)
    console.log(`  AUR      : ${files.pkgbuildPath}`)
    console.log(`  SRCINFO  : ${files.srcinfoPath}`)
  } catch (err) {
    console.error(`[generate-packages] Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
