import fs from "fs"
import path from "path"
import { resolveMitsuConfigDir } from "./provider-errors.js"
import { getCurrentGitBranch, getWorkingDiff } from "./git-workflow.js"

export interface SlashMacro {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly filePath: string
  readonly scope: "project" | "global"
  readonly template: string
}

export interface MacroRenderContext {
  readonly workspaceRoot: string
  readonly args?: string
  readonly branch?: string
  readonly diff?: string
}

const VALID_MACRO_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/i

export function resolveGlobalMacrosDir(configDir?: string): string {
  return path.join(resolveMitsuConfigDir(configDir), "commands")
}

export function resolveProjectMacrosDir(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsu", "commands")
}

function parseMacroMarkdown(raw: string, name: string): {
  readonly title: string
  readonly description: string
  readonly template: string
} {
  let body = raw
  let title = `Macro /${name}`
  let description = `Run custom macro /${name}`

  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
  if (fmMatch) {
    const fm = fmMatch[1]!
    body = fmMatch[2]!.trim()
    const descMatch = /^\s*description\s*:\s*["']?([^"'\r\n]+)["']?/im.exec(fm)
    const titleMatch = /^\s*title\s*:\s*["']?([^"'\r\n]+)["']?/im.exec(fm)
    if (titleMatch?.[1]?.trim()) title = titleMatch[1].trim()
    if (descMatch?.[1]?.trim()) description = descMatch[1].trim()
  } else {
    body = raw.trim()
    const headingMatch = /^#\s+(.+)$/m.exec(body)
    if (headingMatch?.[1]?.trim()) {
      description = headingMatch[1].trim()
    }
  }

  return { title, description, template: body }
}

function scanMacrosDir(dir: string, scope: "project" | "global"): SlashMacro[] {
  if (!fs.existsSync(dir)) return []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const macros: SlashMacro[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".md")) continue
    const stem = entry.name.slice(0, -3).trim().toLowerCase()
    if (!VALID_MACRO_NAME_RE.test(stem)) continue
    const fullPath = path.join(dir, entry.name)
    try {
      const raw = fs.readFileSync(fullPath, "utf8")
      const parsed = parseMacroMarkdown(raw, stem)
      if (!parsed.template) continue
      macros.push({
        name: stem,
        title: parsed.title,
        description: parsed.description,
        filePath: fullPath,
        scope,
        template: parsed.template,
      })
    } catch {
      // Ignore unreadable macro file
    }
  }
  return macros
}

/**
 * Loads custom slash macros from `~/.config/mitsucode/commands/*.md` and `<workspace>/.mitsu/commands/*.md`.
 * Project macros override global macros of the same name.
 */
export function loadSlashMacros(workspaceRoot: string, configDir?: string): SlashMacro[] {
  const byName = new Map<string, SlashMacro>()
  for (const macro of scanMacrosDir(resolveGlobalMacrosDir(configDir), "global")) {
    byName.set(macro.name, macro)
  }
  for (const macro of scanMacrosDir(resolveProjectMacrosDir(workspaceRoot), "project")) {
    byName.set(macro.name, macro)
  }
  return Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name))
}

export function renderMacroTemplate(template: string, ctx: MacroRenderContext): string {
  const needsDiff = /\{\{\s*diff\s*\}\}/i.test(template)
  const needsBranch = /\{\{\s*branch\s*\}\}/i.test(template)

  const argsValue = (ctx.args ?? "").trim()
  const branchValue = ctx.branch ?? (needsBranch ? getCurrentGitBranch(ctx.workspaceRoot) : "")
  const diffValue = ctx.diff ?? (needsDiff ? getWorkingDiff(ctx.workspaceRoot).diff : "")

  return template
    .replace(/\{\{\s*args\s*\}\}/gi, () => argsValue)
    .replace(/\{\{\s*branch\s*\}\}/gi, () => branchValue)
    .replace(/\{\{\s*diff\s*\}\}/gi, () => diffValue)
}
