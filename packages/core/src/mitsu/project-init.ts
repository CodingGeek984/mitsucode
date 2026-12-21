import fs from "fs"
import path from "path"
import { Effect, Schema } from "effect"
import { Instructions } from "../instructions/index.js"

export const MITSU_MD_FILENAME = "MITSU.md"
export const MAX_MITSU_CONTEXT_CHARS = 4_000

const IGNORED_TOP_DIRS = new Set([
  ".git",
  ".mitsucode",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "venv",
  "__pycache__",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  "target",
  ".cache",
  ".idea",
  ".vscode",
])

const DIR_HINTS: Readonly<Record<string, string>> = {
  src: "Primary application source code",
  app: "Application routes / entrypoints",
  packages: "Monorepo workspace packages",
  apps: "Monorepo applications",
  services: "Backend services / microservices",
  lib: "Shared libraries and utilities",
  core: "Core domain logic",
  server: "Backend server code",
  client: "Client / frontend code",
  web: "Web frontend",
  api: "API handlers / endpoints",
  cmd: "CLI / binary entrypoints",
  internal: "Private internal packages",
  pkg: "Reusable public packages",
  tests: "Automated test suites",
  test: "Automated test suites",
  e2e: "End-to-end tests",
  scripts: "Automation, build, and maintenance scripts",
  script: "Automation, build, and maintenance scripts",
  docs: "Project documentation",
  config: "Configuration files",
  migrations: "Database schema migrations",
  prisma: "Prisma ORM schema and migrations",
  public: "Static public assets",
  assets: "Static media and assets",
  infra: "Infrastructure as code",
  docker: "Container definitions",
}

const KNOWN_NODE_FRAMEWORKS: readonly [string, string][] = [
  ["next", "Next.js"],
  ["react", "React"],
  ["solid-js", "SolidJS"],
  ["vue", "Vue"],
  ["svelte", "Svelte"],
  ["hono", "Hono"],
  ["express", "Express"],
  ["fastify", "Fastify"],
  ["@nestjs/core", "NestJS"],
  ["effect", "Effect"],
  ["drizzle-orm", "Drizzle ORM"],
  ["prisma", "Prisma"],
  ["tailwindcss", "Tailwind CSS"],
  ["vite", "Vite"],
  ["typescript", "TypeScript"],
  ["zod", "Zod"],
]

const IMPORTANT_SCRIPTS = [
  "dev",
  "start",
  "build",
  "build:release",
  "test",
  "typecheck",
  "lint",
  "check",
  "format",
]

export interface ProjectCommand {
  readonly label: string
  readonly command: string
}

export interface ProjectProfile {
  readonly name: string
  readonly description?: string
  readonly root: string
  readonly stacks: readonly string[]
  readonly packageManager?: string
  readonly workspaces: readonly string[]
  readonly commands: readonly ProjectCommand[]
  readonly directories: readonly { readonly name: string; readonly hint?: string }[]
  readonly configFiles: readonly string[]
}

export interface InitMitsuResult {
  readonly ok: boolean
  readonly status: "created" | "overwritten" | "exists"
  readonly path: string
  readonly content?: string
  readonly profile: ProjectProfile
  readonly title: string
  readonly message: string
  readonly variant: "success" | "warning" | "info"
}

export interface MitsuContextSnippet {
  readonly path: string
  readonly content: string
  readonly truncated: boolean
}

function detectNodePackageManager(root: string, pkg: Record<string, unknown>): string {
  if (typeof pkg.packageManager === "string") {
    const pm = pkg.packageManager.split("@")[0]?.trim()
    if (pm) return pm
  }
  if (fs.existsSync(path.join(root, "bun.lock")) || fs.existsSync(path.join(root, "bun.lockb"))) return "bun"
  if (fs.existsSync(path.join(root, "pnpm-lock.yaml"))) return "pnpm"
  if (fs.existsSync(path.join(root, "yarn.lock"))) return "yarn"
  return "npm"
}

function runPrefix(pm: string): string {
  if (pm === "bun") return "bun run"
  if (pm === "pnpm") return "pnpm"
  if (pm === "yarn") return "yarn"
  return "npm run"
}

export function analyzeProject(workspaceRoot: string): ProjectProfile {
  const root = path.resolve(workspaceRoot)
  let name = path.basename(root) || "project"
  let description: string | undefined
  let packageManager: string | undefined
  const stacks: string[] = []
  const workspaces: string[] = []
  const commands: ProjectCommand[] = []
  const seenCommands = new Set<string>()
  const configFiles: string[] = []

  const addStack = (label: string) => {
    if (!stacks.includes(label)) stacks.push(label)
  }
  const addCommand = (label: string, command: string) => {
    const key = `${label}::${command}`
    if (seenCommands.has(key)) return
    seenCommands.add(key)
    commands.push({ label, command })
  }

  // 1. Node / TypeScript / Bun (package.json)
  const pkgPath = path.join(root, "package.json")
  if (fs.existsSync(pkgPath)) {
    configFiles.push("package.json")
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>
      if (typeof pkg.name === "string" && pkg.name.trim()) name = pkg.name.trim()
      if (typeof pkg.description === "string" && pkg.description.trim()) description = pkg.description.trim()
      packageManager = detectNodePackageManager(root, pkg)
      addStack(packageManager === "bun" ? "Bun / TypeScript" : "Node.js")

      const allDeps: Record<string, unknown> = {
        ...(pkg.dependencies && typeof pkg.dependencies === "object" ? (pkg.dependencies as Record<string, unknown>) : {}),
        ...(pkg.devDependencies && typeof pkg.devDependencies === "object"
          ? (pkg.devDependencies as Record<string, unknown>)
          : {}),
      }
      for (const [dep, label] of KNOWN_NODE_FRAMEWORKS) {
        if (dep in allDeps) addStack(label)
      }

      if (Array.isArray(pkg.workspaces)) {
        for (const ws of pkg.workspaces) {
          if (typeof ws === "string") workspaces.push(ws)
        }
      } else if (pkg.workspaces && typeof pkg.workspaces === "object") {
        const pkgs = (pkg.workspaces as Record<string, unknown>).packages
        if (Array.isArray(pkgs)) {
          for (const ws of pkgs) {
            if (typeof ws === "string") workspaces.push(ws)
          }
        }
      }

      const scripts = pkg.scripts && typeof pkg.scripts === "object" ? (pkg.scripts as Record<string, unknown>) : {}
      const prefix = runPrefix(packageManager)
      for (const key of IMPORTANT_SCRIPTS) {
        if (typeof scripts[key] === "string" && scripts[key].trim()) {
          const cmdText = String(scripts[key]).trim()
          if (key === "test" && /do not run tests from root/i.test(cmdText)) continue
          addCommand(key, `${prefix} ${key}`)
        }
      }
      // Include a couple of additional build:* or test:* scripts if present and list is still short
      if (commands.length < 6) {
        for (const [key, val] of Object.entries(scripts)) {
          if (commands.length >= 8) break
          if (typeof val !== "string" || IMPORTANT_SCRIPTS.includes(key)) continue
          if (/^(?:build|test|dev|typecheck|lint):/.test(key)) {
            addCommand(key, `${prefix} ${key}`)
          }
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  // 2. Python (pyproject.toml / requirements.txt)
  const pyprojectPath = path.join(root, "pyproject.toml")
  const requirementsPath = path.join(root, "requirements.txt")
  if (fs.existsSync(pyprojectPath)) {
    configFiles.push("pyproject.toml")
    addStack("Python")
    try {
      const raw = fs.readFileSync(pyprojectPath, "utf8")
      const nameMatch = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(raw)
      if (nameMatch?.[1] && !fs.existsSync(pkgPath)) name = nameMatch[1]
      if (/\bfastapi\b/i.test(raw)) addStack("FastAPI")
      if (/\bdjango\b/i.test(raw)) addStack("Django")
      if (/\bflask\b/i.test(raw)) addStack("Flask")
      if (/\bpytest\b/i.test(raw)) addCommand("test", "pytest")
      if (/\bruff\b/i.test(raw)) addCommand("lint", "ruff check .")
      if (/\bmypy\b/i.test(raw)) addCommand("typecheck", "mypy .")
      if (fs.existsSync(path.join(root, "uv.lock"))) {
        packageManager ??= "uv"
        addCommand("install", "uv sync")
      } else if (fs.existsSync(path.join(root, "poetry.lock"))) {
        packageManager ??= "poetry"
        addCommand("install", "poetry install")
      }
    } catch {
      // Ignore unreadable pyproject.toml
    }
  } else if (fs.existsSync(requirementsPath)) {
    configFiles.push("requirements.txt")
    addStack("Python")
    addCommand("test", "pytest")
  }

  // 3. Go (go.mod)
  const goModPath = path.join(root, "go.mod")
  if (fs.existsSync(goModPath)) {
    configFiles.push("go.mod")
    addStack("Go")
    try {
      const raw = fs.readFileSync(goModPath, "utf8")
      const modMatch = /^module\s+(\S+)/m.exec(raw)
      if (modMatch?.[1] && !fs.existsSync(pkgPath)) name = modMatch[1].split("/").at(-1) ?? modMatch[1]
      const goVer = /^go\s+(\S+)/m.exec(raw)
      if (goVer?.[1]) addStack(`Go ${goVer[1]}`)
    } catch {
      // Ignore unreadable go.mod
    }
    addCommand("build", "go build ./...")
    addCommand("test", "go test ./...")
  }

  // 4. Rust (Cargo.toml)
  const cargoPath = path.join(root, "Cargo.toml")
  if (fs.existsSync(cargoPath)) {
    configFiles.push("Cargo.toml")
    addStack("Rust")
    try {
      const raw = fs.readFileSync(cargoPath, "utf8")
      const crateMatch = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(raw)
      if (crateMatch?.[1] && !fs.existsSync(pkgPath)) name = crateMatch[1]
    } catch {
      // Ignore unreadable Cargo.toml
    }
    addCommand("build", "cargo build")
    addCommand("test", "cargo test")
    addCommand("lint", "cargo clippy")
  }

  // Notable config files
  for (const candidate of ["tsconfig.json", "Dockerfile", "docker-compose.yml", ".env.example", ".gitignore", "AGENTS.md"]) {
    if (fs.existsSync(path.join(root, candidate)) && !configFiles.includes(candidate)) {
      configFiles.push(candidate)
    }
  }

  // Top-level directories
  const directories: { readonly name: string; readonly hint?: string }[] = []
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (IGNORED_TOP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue
      directories.push({
        name: `${entry.name}/`,
        hint: DIR_HINTS[entry.name.toLowerCase()],
      })
      if (directories.length >= 12) break
    }
  } catch {
    // Ignore unreadable root
  }

  return {
    name,
    description,
    root,
    stacks: stacks.length > 0 ? stacks : ["General"],
    packageManager,
    workspaces,
    commands,
    directories,
    configFiles,
  }
}

export function renderMitsuMd(profile: ProjectProfile): string {
  const lines: string[] = []
  lines.push(`# ${profile.name} — MITSU.md`)
  lines.push("")
  if (profile.description) {
    lines.push(`> ${profile.description}`)
    lines.push("")
  }

  lines.push("## Stack & Runtime")
  lines.push(`- **Stack**: ${profile.stacks.join(", ")}`)
  if (profile.packageManager) lines.push(`- **Package manager**: \`${profile.packageManager}\``)
  if (profile.workspaces.length > 0) {
    lines.push(`- **Workspaces**: ${profile.workspaces.map((w) => `\`${w}\``).join(", ")}`)
  }
  if (profile.configFiles.length > 0) {
    lines.push(`- **Key files**: ${profile.configFiles.map((f) => `\`${f}\``).join(", ")}`)
  }
  lines.push("")

  if (profile.commands.length > 0) {
    lines.push("## Commands")
    for (const cmd of profile.commands) {
      lines.push(`- **${cmd.label}**: \`${cmd.command}\``)
    }
    lines.push("")
  }

  if (profile.directories.length > 0) {
    lines.push("## Key Directories")
    for (const dir of profile.directories) {
      lines.push(dir.hint ? `- \`${dir.name}\` — ${dir.hint}` : `- \`${dir.name}\``)
    }
    lines.push("")
  }

  lines.push("## Security & Conventions")
  lines.push("- Never hardcode secrets, API keys, tokens, or passwords; load them from environment variables.")
  lines.push("- Keep `.env` out of version control (commit only `.env.example`).")
  lines.push("- Run `/scan` for instant 0-token local security checks and `ctrl+f` to review findings.")
  lines.push("")

  return lines.join("\n")
}

export function generateMitsuMd(
  workspaceRoot: string,
  options?: { readonly force?: boolean },
): InitMitsuResult {
  const root = path.resolve(workspaceRoot)
  const targetPath = path.join(root, MITSU_MD_FILENAME)
  const profile = analyzeProject(root)
  const existed = fs.existsSync(targetPath)

  if (existed && !options?.force) {
    return {
      ok: false,
      status: "exists",
      path: targetPath,
      profile,
      variant: "warning",
      title: "MITSU.md already exists",
      message: `${targetPath} was not overwritten. Run /init --force to regenerate.`,
    }
  }

  const content = renderMitsuMd(profile)
  fs.writeFileSync(targetPath, content, "utf8")
  const status = existed ? "overwritten" : "created"
  return {
    ok: true,
    status,
    path: targetPath,
    content,
    profile,
    variant: "success",
    title: status === "overwritten" ? "MITSU.md regenerated" : "MITSU.md created",
    message: `Saved project passport (${content.length} chars) to ${MITSU_MD_FILENAME}. Loaded automatically into session context.`,
  }
}

export function readMitsuContext(
  workspaceRoot: string,
  maxChars = MAX_MITSU_CONTEXT_CHARS,
): MitsuContextSnippet | undefined {
  const root = path.resolve(workspaceRoot)
  const filePath = path.join(root, MITSU_MD_FILENAME)
  try {
    if (!fs.existsSync(filePath)) return undefined
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return undefined
    const raw = fs.readFileSync(filePath, "utf8").trim()
    if (!raw) return undefined
    if (raw.length <= maxChars) {
      return { path: filePath, content: raw, truncated: false }
    }
    const suffix = "\n\n[MITSU.md truncated to preserve context window budget]"
    const sliceLen = Math.max(0, maxChars - suffix.length)
    return {
      path: filePath,
      content: raw.slice(0, sliceLen).trimEnd() + suffix,
      truncated: true,
    }
  } catch {
    return undefined
  }
}

const MitsuPassportSchema = Schema.Struct({
  path: Schema.String,
  content: Schema.String,
})

const MITSU_PASSPORT_KEY = Instructions.Key.make("mitsu/project-passport")

/**
 * Loads MITSU.md from the active directory or project root (bounded to MAX_MITSU_CONTEXT_CHARS)
 * as an Instruction source for SessionContext so the agent knows project stack and commands on turn 1.
 */
export function buildMitsuProjectInstructions(
  directories: readonly string[],
  maxChars = MAX_MITSU_CONTEXT_CHARS,
): Instructions.List {
  let found: MitsuContextSnippet | undefined
  const seen = new Set<string>()
  for (const dir of directories) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    found = readMitsuContext(resolved, maxChars)
    if (found) break
  }
  if (!found) return Instructions.empty
  const value = { path: found.path, content: found.content }
  return Instructions.make({
    key: MITSU_PASSPORT_KEY,
    codec: Schema.toCodecJson(MitsuPassportSchema),
    read: Effect.succeed(value),
    render: {
      initial: (item) => `Project passport from ${item.path}:\n${item.content}`,
      changed: (_prev, next) => `Updated project passport from ${next.path}:\n${next.content}`,
      removed: () => "Project passport (MITSU.md) was removed.",
    },
  })
}

export function executeInitCommand(workspaceRoot: string, input?: string): InitMitsuResult {
  const args = (input ?? "").trim().split(/\s+/).filter(Boolean)
  const force = args.some((arg) => arg === "--force" || arg === "-f" || arg.toLowerCase() === "force")
  return generateMitsuMd(workspaceRoot, { force })
}
