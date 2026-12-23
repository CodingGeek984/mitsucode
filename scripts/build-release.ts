#!/usr/bin/env bun

import { $ } from "bun"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { mkdir, rm } from "node:fs/promises"
import path from "node:path"
import type { BunPlugin } from "bun"
import { createSolidTransformPlugin } from "@opentui/solid/bun-plugin"
import { discoverPluginRuntimeSpecifiers, pluginRuntimeLoaderCode } from "@mitsucode/plugin/runtime-modules"
import cliPkg from "../packages/cli/package.json"
import rootPkg from "../package.json"
import { buildAppArchive } from "../packages/cli/script/app-assets"
import { resolveOpencodePty } from "../packages/cli/script/opencode-pty"
import { resolveRipgrep } from "../packages/cli/script/ripgrep"
import { bundledModelsSnapshot, modelsSnapshotPlugin } from "../packages/core/script/models-snapshot"
import { UPSTREAM_OPENCODE_VERSION } from "../packages/core/src/app"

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
  readonly bunTarget: Bun.Build.CompileTarget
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

async function sha256File(filePath: string): Promise<string> {
  const data = await Bun.file(filePath).arrayBuffer()
  return createHash("sha256").update(new Uint8Array(data)).digest("hex")
}

async function createArchive(
  target: ReleaseTargetSpec,
  binaryDir: string,
  archivePath: string,
): Promise<void> {
  await rm(archivePath, { force: true })
  if (target.archiveExt === "tar.gz") {
    await $`tar -czf ${archivePath} -C ${binaryDir} ${target.binaryName}`
    return
  }

  // ZIP archive for Windows target
  const binaryFullPath = path.join(binaryDir, target.binaryName)
  if (process.platform === "win32") {
    await $`powershell -NoProfile -Command "Compress-Archive -Path '${binaryFullPath}' -DestinationPath '${archivePath}' -Force"`
    return
  }

  if (Bun.which("zip")) {
    await $`zip -q -j ${archivePath} ${binaryFullPath}`
    return
  }

  if (Bun.which("python3")) {
    await $`python3 -c "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED); z.write(sys.argv[2], sys.argv[3]); z.close()" ${archivePath} ${binaryFullPath} ${target.binaryName}`
    return
  }

  throw new Error("Cannot create .zip archive: neither 'zip' nor 'python3' found in PATH")
}

async function main() {
  const repoRoot = path.resolve(import.meta.dirname, "..")
  const cliDir = path.join(repoRoot, "packages", "cli")

  const targetArg = process.argv.find((a) => a.startsWith("--target="))?.slice("--target=".length)
  const outdirArg = process.argv.find((a) => a.startsWith("--outdir="))?.slice("--outdir=".length)
  const versionArg = process.argv.find((a) => a.startsWith("--version="))?.slice("--version=".length)
  const skipInstall = process.argv.includes("--skip-install")
  const skipRipgrep = process.argv.includes("--skip-ripgrep")
  const noArchive = process.argv.includes("--no-archive")

  const rawVersion = (versionArg ?? process.env.MITSUCODE_VERSION ?? process.env.OPENCODE_VERSION ?? rootPkg.version ?? "1.0.0")
    .trim()
    .replace(/^v/i, "")
  const outdir = path.resolve(repoRoot, outdirArg ?? path.join("dist", "release"))
  const targets = parseTargetsArg(targetArg)

  console.log(`[MitsuCode Build] version=${rawVersion} targets=${targets.map((t) => t.id).join(", ")}`)
  console.log(`[MitsuCode Build] outdir=${outdir}`)

  await mkdir(outdir, { recursive: true })
  process.chdir(cliDir)

  // Install cross-platform native bindings when building non-host targets (OpenTUI Zig/FFI + PTY)
  const needsCrossInstall =
    !skipInstall &&
    targets.some((t) => t.os !== process.platform || t.arch !== process.arch)
  if (needsCrossInstall) {
    console.log("[MitsuCode Build] Installing cross-platform native packages (@opentui/core, @opencode/pty)...")
    await $`bun install --os="*" --cpu="*" --libc="*" @opentui/core@${cliPkg.dependencies["@opentui/core"]} @opencode/pty@${cliPkg.dependencies["@opencode/pty"]}`
  }

  const solidPlugin = createSolidTransformPlugin()
  const modelsSnapshot = modelsSnapshotPlugin(await bundledModelsSnapshot())

  const appArchive = path.join(cliDir, ".cache", "bun-app-archive.bin")
  await mkdir(path.dirname(appArchive), { recursive: true })
  await Bun.write(appArchive, await buildAppArchive("latest", rawVersion, { skipBuild: true }))
  const appAssetsPlugin: BunPlugin = {
    name: "opencode-app-assets",
    setup(build) {
      build.onResolve({ filter: /^virtual:opencode-app-assets$/ }, () => ({
        path: "opencode-app-assets",
        namespace: "opencode",
      }))
      build.onLoad({ filter: /^opencode-app-assets$/, namespace: "opencode" }, () => ({
        loader: "js",
        contents: `import { readFileSync } from "node:fs"
import archive from ${JSON.stringify(appArchive.replaceAll("\\", "/"))} with { type: "file" }
export default () => readFileSync(archive)`,
      }))
    },
  }

  const pluginRuntimeEntries = discoverPluginRuntimeSpecifiers()
  const pluginRuntimeModulesSource = [
    "export const resolveHostPackageRoots = () => []",
    "const modules = {",
    ...[...pluginRuntimeEntries.keys()].map(
      (specifier) => `  ${JSON.stringify(specifier)}: ${pluginRuntimeLoaderCode(specifier, pluginRuntimeEntries)},`,
    ),
    "}",
    "export const loadRuntimeModules = () => modules",
  ].join("\n")

  const pluginRuntimePlugin: BunPlugin = {
    name: "opencode-plugin-runtime",
    setup(build) {
      build.onLoad({ filter: /plugin[/\\]src[/\\]runtime-modules\.ts$/ }, () => ({
        contents: pluginRuntimeModulesSource,
        loader: "ts",
      }))
      build.onLoad({ filter: /[/\\]internal[/\\]httpApi(?:Scalar|Swagger)\.js$/ }, () => ({
        contents:
          'export const css = ""; export const javascript = \'document.body.textContent = "Scalar/Swagger UI assets are not bundled in MitsuCode"\'',
        loader: "js",
      }))
    },
  }

  const wsReexportPlugin: BunPlugin = {
    name: "ws-named-reexports",
    setup(build) {
      build.onLoad({ filter: /platform-node-shared[/\\]dist[/\\]NodeWS\.js$/ }, () => ({
        contents:
          'export { createWebSocketStream, extension, Receiver, Sender, subprotocol, WebSocket, WebSocketServer } from "ws"',
        loader: "js",
      }))
    },
  }

  const checksumLines: string[] = []

  for (const target of targets) {
    console.log(`[MitsuCode Build] Compiling ${target.id} (${target.bunTarget})...`)
    const targetDir = path.join(outdir, target.id)
    await rm(targetDir, { recursive: true, force: true })
    await mkdir(targetDir, { recursive: true })

    const opencodePty = await resolveOpencodePty({
      platform: target.os,
      arch: target.arch,
      ...(target.os === "linux" ? { libc: "glibc" } : {}),
    })
    const opencodePtyPlugin: BunPlugin = {
      name: "opencode-pty-binary",
      setup(build) {
        build.onLoad({ filter: /persistent-pty[/\\]pty-binding\.ts$/ }, () => ({
          loader: "js",
          contents: opencodePty
            ? `import file from ${JSON.stringify(opencodePty.source)} with { type: "file" }
export default { path: file, version: ${JSON.stringify(opencodePty.version)}, sha256: ${JSON.stringify(opencodePty.sha256)} }`
            : "export default undefined",
        }))
      },
    }

    const ripgrep = skipRipgrep
      ? undefined
      : await resolveRipgrep({ os: target.os, arch: target.arch })
    const ripgrepPlugin: BunPlugin = {
      name: "ripgrep-binary",
      setup(build) {
        build.onLoad({ filter: /ripgrep[/\\]bundled\.ts$/ }, () => ({
          loader: "js",
          contents: ripgrep
            ? `import file from ${JSON.stringify(ripgrep.path.replaceAll("\\", "/"))} with { type: "file" }
export default { path: file, sha256: ${JSON.stringify(ripgrep.sha256)} }`
            : "export default undefined",
        }))
      },
    }

    const parcelWatcherPackage = `@parcel/watcher-${target.os}-${target.arch}${target.os === "linux" ? "-glibc" : ""}`
    const parcelWatcherPlugin: BunPlugin = {
      name: "parcel-watcher-binding",
      setup(build) {
        build.onLoad({ filter: /filesystem[/\\]watcher-binding\.ts$/ }, () => ({
          contents: `export default () => require(${JSON.stringify(parcelWatcherPackage)})`,
          loader: "js",
        }))
      },
    }

    const irohPackage =
      target.os === "darwin" && target.arch === "x64"
        ? undefined
        : `@number0/iroh-${target.os}-${target.arch}${target.os === "linux" ? "-gnu" : target.os === "win32" ? "-msvc" : ""}`
    const irohBindingPlugin: BunPlugin = {
      name: "iroh-binding",
      setup(build) {
        build.onLoad({ filter: /machine[/\\]iroh-binding\.ts$/ }, () => ({
          contents: `export default async () => ${irohPackage ? `require(${JSON.stringify(irohPackage)})` : "undefined"}`,
          loader: "js",
        }))
      },
    }

    const outfile = path.join(targetDir, target.binaryName)
    const result = await Bun.build({
      entrypoints: ["./src/index.ts", "./src/photon-worker.ts", "./src/claude-folder-worker.ts"],
      tsconfig: "./tsconfig.json",
      plugins: [
        appAssetsPlugin,
        solidPlugin,
        parcelWatcherPlugin,
        irohBindingPlugin,
        opencodePtyPlugin,
        ripgrepPlugin,
        pluginRuntimePlugin,
        wsReexportPlugin,
        modelsSnapshot,
      ],
      external: ["node-gyp"],
      format: "esm",
      minify: true,
      bytecode: true,
      sourcemap: "none",
      splitting: true,
      compile: {
        autoloadBunfig: false,
        autoloadDotenv: false,
        autoloadTsconfig: true,
        autoloadPackageJson: true,
        target: target.bunTarget,
        outfile,
        execArgv: [
          "--smol",
          `--user-agent=opencode/latest/${rawVersion === "1.0.0" ? UPSTREAM_OPENCODE_VERSION : rawVersion}/cli`,
          "--use-system-ca",
          "--no-warnings",
          "--",
        ],
        windows: {},
      },
      define: {
        OPENCODE_VERSION: JSON.stringify(rawVersion),
        OPENCODE_CLI_NAME: JSON.stringify("mitsucode"),
        OPENCODE_CHANNEL: JSON.stringify("latest"),
        OPENCODE_ARTIFACT: JSON.stringify("cli"),
        OPENCODE_LIBC: target.os === "linux" ? JSON.stringify("glibc") : "undefined",
        FFF_LIBC: target.os === "linux" ? JSON.stringify("gnu") : "undefined",
        ...(target.os === "linux" ? { "process.env.OPENTUI_LIBC": JSON.stringify("glibc") } : {}),
      },
    })

    if (!result.success) {
      for (const log of result.logs) console.error(log)
      process.exit(1)
    }

    if (target.os !== "win32" && fs.existsSync(outfile)) {
      fs.chmodSync(outfile, 0o755)
    }

    if (!noArchive) {
      const archiveName = archiveFileName(target)
      const archivePath = path.join(outdir, archiveName)
      await createArchive(target, targetDir, archivePath)
      const digest = await sha256File(archivePath)
      checksumLines.push(formatSha256Line(digest, archiveName))
      console.log(`[MitsuCode Build] Packaged ${archiveName} (sha256: ${digest.slice(0, 16)}...)`)
    }
  }

  if (checksumLines.length > 0) {
    const checksumsPath = path.join(outdir, "checksums.txt")
    await Bun.write(checksumsPath, `${checksumLines.join("\n")}\n`)
    console.log(`[MitsuCode Build] Wrote ${checksumsPath}`)
  }
}

if (import.meta.main) {
  await main()
}
