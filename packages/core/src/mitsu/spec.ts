import fs from "node:fs"
import path from "node:path"
import type { ToolDefinition } from "@mitsucode/ai/effect"
import { buildProjectMemoryBlock } from "./memory.js"
import { buildSymbolMap, renderSymbolMapSlice } from "./symbol-map.js"
import { ensureGitExcludeEntries } from "./undo.js"

export type SpecStatus = "draft" | "approved" | "in_progress" | "done"

export interface SpecFileContract {
  readonly file: string
  readonly action: "create" | "modify"
  readonly responsibility: string
}

export interface SpecStep {
  readonly index: number
  readonly done: boolean
  readonly description: string
  readonly files: readonly string[]
  readonly verify?: string
}

export interface SpecDocument {
  readonly title: string
  readonly status: SpecStatus
  readonly goal: string
  readonly files: readonly SpecFileContract[]
  readonly risks: readonly string[]
  readonly steps: readonly SpecStep[]
}

const MUTATING_TOOLS = new Set(["write", "edit", "multi_edit", "patch", "shell", "bash", "execute"])

const SPEC_LOCK_TTL_MS = 10 * 60 * 1000
let planningLockActive = false

function resolveSpecLockPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsu", "spec.lock")
}

export function setSpecPlanningLock(active: boolean, workspaceRoot?: string): void {
  planningLockActive = active
  if (!workspaceRoot) return
  const lockPath = resolveSpecLockPath(workspaceRoot)
  try {
    if (active) {
      ensureGitExcludeEntries(workspaceRoot, [".mitsu/spec.md", ".mitsu/spec.lock"])
      fs.mkdirSync(path.dirname(lockPath), { recursive: true })
      fs.writeFileSync(lockPath, String(Date.now()), "utf8")
    } else if (fs.existsSync(lockPath)) {
      fs.rmSync(lockPath, { force: true })
    }
  } catch {
    // non-fatal
  }
}

export function isSpecPlanningLockActive(workspaceRoot?: string): boolean {
  if (planningLockActive) return true
  if (!workspaceRoot) return false
  const lockPath = resolveSpecLockPath(workspaceRoot)
  try {
    if (!fs.existsSync(lockPath)) return false
    const ts = Number(fs.readFileSync(lockPath, "utf8").trim())
    if (Number.isFinite(ts) && Date.now() - ts > SPEC_LOCK_TTL_MS) {
      fs.rmSync(lockPath, { force: true })
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Filters out mutating tools during /spec planning so the model cannot modify files before approval.
 */
export function filterToolsForSpecPlanning<T extends Pick<ToolDefinition, "name">>(tools: readonly T[]): T[] {
  return tools.filter((t) => !MUTATING_TOOLS.has(t.name.toLowerCase()))
}

export function resolveSpecFilePath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".mitsu", "spec.md")
}

export function renderSpecMarkdown(spec: SpecDocument): string {
  const lines = [
    `# Spec: ${spec.title}`,
    `Status: ${spec.status}`,
    "",
    "## Goal",
    spec.goal.trim(),
    "",
    "## Files & Contracts",
    "| File | Action | Responsibility |",
    "| :--- | :--- | :--- |",
    ...spec.files.map((f) => `| \`${f.file}\` | ${f.action} | ${f.responsibility} |`),
    "",
    "## Edge Cases & Risks",
    ...(spec.risks.length > 0 ? spec.risks.map((r) => `- ${r}`) : ["- None noted yet."]),
    "",
    "## Steps",
    ...spec.steps.map((s) => {
      const filesTag = s.files.length > 0 ? ` [files: ${s.files.join(", ")}]` : ""
      const verifyTag = s.verify ? ` (verify: ${s.verify})` : ""
      return `- [${s.done ? "x" : " "}] ${s.index}. ${s.description}${filesTag}${verifyTag}`
    }),
    "",
  ]
  return lines.join("\n")
}

export function parseSpecMarkdown(raw: string): SpecDocument | null {
  const titleMatch = /^#\s+Spec:\s*(.+)$/m.exec(raw)
  if (!titleMatch) return null
  const title = titleMatch[1]!.trim()

  const statusMatch = /^Status:\s*(draft|approved|in_progress|done)\b/im.exec(raw)
  const status = (statusMatch?.[1]?.toLowerCase() as SpecStatus | undefined) ?? "draft"

  const sections = new Map<string, string>()
  const sectionLines = raw.split(/\r?\n/)
  let activeHeading: string | null = null
  let buf: string[] = []
  for (const line of sectionLines) {
    const h = /^##\s+(.+)$/.exec(line.trim())
    if (h) {
      if (activeHeading !== null) sections.set(activeHeading, buf.join("\n").trim())
      activeHeading = h[1]!.trim().toLowerCase()
      buf = []
    } else if (activeHeading !== null) {
      buf.push(line)
    }
  }
  if (activeHeading !== null) sections.set(activeHeading, buf.join("\n").trim())
  const section = (name: string): string => sections.get(name.toLowerCase()) ?? ""

  const goal = section("Goal")

  const files: SpecFileContract[] = []
  for (const line of section("Files & Contracts").split(/\r?\n/)) {
    const m = /^\|\s*`?([^|`]+)`?\s*\|\s*(create|modify)\s*\|\s*([^|]+)\|/i.exec(line.trim())
    if (m) {
      files.push({
        file: m[1]!.trim(),
        action: m[2]!.toLowerCase() === "create" ? "create" : "modify",
        responsibility: m[3]!.trim(),
      })
    }
  }

  const risks: string[] = []
  for (const line of section("Edge Cases & Risks").split(/\r?\n/)) {
    const m = /^-\s+(.+)$/.exec(line.trim())
    if (m) risks.push(m[1]!.trim())
  }

  const steps: SpecStep[] = []
  for (const line of section("Steps").split(/\r?\n/)) {
    const m = /^-\s+\[([ xX])\]\s+(\d+)\.\s+(.+)$/.exec(line.trim())
    if (!m) continue
    const done = m[1]!.toLowerCase() === "x"
    const index = Number(m[2])
    let desc = m[3]!.trim()
    let verify: string | undefined
    const verifyMatch = /\(verify:\s*([^)]+)\)\s*$/i.exec(desc)
    if (verifyMatch) {
      verify = verifyMatch[1]!.trim()
      desc = desc.slice(0, verifyMatch.index).trim()
    }
    let stepFiles: string[] = []
    const filesMatch = /\[files:\s*([^\]]+)\]\s*$/i.exec(desc)
    if (filesMatch) {
      stepFiles = filesMatch[1]!
        .split(",")
        .map((f) => f.trim().replace(/^`|`$/g, ""))
        .filter(Boolean)
      desc = desc.slice(0, filesMatch.index).trim()
    }
    steps.push({ index, done, description: desc, files: stepFiles, verify })
  }

  return { title, status, goal, files, risks, steps }
}

export function loadSpec(workspaceRoot: string): SpecDocument | null {
  const filePath = resolveSpecFilePath(workspaceRoot)
  if (!fs.existsSync(filePath)) return null
  try {
    return parseSpecMarkdown(fs.readFileSync(filePath, "utf8"))
  } catch {
    return null
  }
}

export function saveSpec(workspaceRoot: string, spec: SpecDocument): string {
  ensureGitExcludeEntries(workspaceRoot, [".mitsu/spec.md"])
  const filePath = resolveSpecFilePath(workspaceRoot)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, renderSpecMarkdown(spec), "utf8")
  return filePath
}

export function createDraftSpecTemplate(workspaceRoot: string, taskDescription: string): SpecDocument {
  const clean = taskDescription.trim()
  const spec: SpecDocument = {
    title: clean.slice(0, 72) || "Untitled Feature",
    status: "draft",
    goal: clean,
    files: [],
    risks: ["Verify edge cases and backward compatibility before implementation."],
    steps: [{ index: 1, done: false, description: `Implement: ${clean}`, files: [], verify: "typecheck & tests" }],
  }
  saveSpec(workspaceRoot, spec)
  return spec
}

export function approveSpec(workspaceRoot: string): SpecDocument | null {
  const spec = loadSpec(workspaceRoot)
  if (!spec) return null
  const updated: SpecDocument = { ...spec, status: "approved" }
  saveSpec(workspaceRoot, updated)
  return updated
}

export function markSpecStepDone(workspaceRoot: string, stepIndex: number): SpecDocument | null {
  const spec = loadSpec(workspaceRoot)
  if (!spec) return null
  const nextSteps = spec.steps.map((s) => (s.index === stepIndex ? { ...s, done: true } : s))
  const allDone = nextSteps.length > 0 && nextSteps.every((s) => s.done)
  const updated: SpecDocument = {
    ...spec,
    status: allDone ? "done" : "in_progress",
    steps: nextSteps,
  }
  saveSpec(workspaceRoot, updated)
  return updated
}

export function resetSpec(workspaceRoot: string): string {
  const filePath = resolveSpecFilePath(workspaceRoot)
  if (!fs.existsSync(filePath)) return "No active .mitsu/spec.md to reset."
  const archiveDir = path.join(path.resolve(workspaceRoot), ".mitsu", "spec-archive")
  fs.mkdirSync(archiveDir, { recursive: true })
  ensureGitExcludeEntries(workspaceRoot, [".mitsu/spec.md", ".mitsu/spec-archive/"])
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const dest = path.join(archiveDir, `spec-${stamp}.md`)
  fs.renameSync(filePath, dest)
  return `Archived .mitsu/spec.md to ${dest}.`
}

/**
 * Returns true if the pending steps do not overlap on any file path,
 * making them safe to execute in parallel via /swarm git worktrees.
 */
export function arePendingStepsIndependent(spec: SpecDocument): boolean {
  const pending = spec.steps.filter((s) => !s.done)
  if (pending.length < 2) return false
  const seen = new Set<string>()
  for (const step of pending) {
    if (step.files.length === 0) return false
    for (const f of step.files) {
      const norm = f.toLowerCase()
      if (seen.has(norm)) return false
      seen.add(norm)
    }
  }
  return true
}

export function buildSpecPlanningPrompt(workspaceRoot: string, taskDescription: string): string {
  const mapRes = buildSymbolMap(workspaceRoot)
  const mapSlice = renderSymbolMapSlice(mapRes.files, 450)
  const memory = buildProjectMemoryBlock(workspaceRoot, { lowTpmMode: true })
  return [
    "[SPEC PLANNING MODE — STRICTLY READ-ONLY]",
    "DO NOT call write, edit, multi_edit, patch, or mutating shell commands.",
    "Produce a concise architectural specification matching this exact Markdown format for `.mitsu/spec.md`:",
    "",
    "# Spec: <Title>",
    "Status: draft",
    "## Goal",
    "<1-3 sentences>",
    "## Files & Contracts",
    "| File | Action | Responsibility |",
    "| :--- | :--- | :--- |",
    "## Edge Cases & Risks",
    "- <3-5 concise bullets>",
    "## Steps",
    "- [ ] 1. <Step description> [files: path/a.ts] (verify: <check>)",
    "",
    `Task: ${taskDescription}`,
    ...(memory ? ["", memory] : []),
    ...(mapSlice ? ["", mapSlice] : []),
    "",
    "Wait for user `/spec approve` or `/spec edit` before writing any code.",
  ].join("\n")
}

export function buildSpecStepExecutionPrompt(spec: SpecDocument, step: SpecStep): string {
  return [
    `[SPEC RUN — Step ${step.index}/${spec.steps.length}: ${spec.title}]`,
    `Goal: ${spec.goal}`,
    `Step ${step.index}: ${step.description}`,
    ...(step.files.length > 0 ? [`Target files: ${step.files.join(", ")}`] : []),
    ...(step.verify ? [`Verification criteria: ${step.verify}`] : []),
    "",
    "Instructions:",
    "1. Implement ONLY this step with minimal surgical edits.",
    "2. Run the verification check for this step.",
    `3. Mark step ${step.index} as \`- [x]\` in \`.mitsu/spec.md\` (and set \`Status: done\` if all steps are complete).`,
  ].join("\n")
}

export function formatSpecSummary(spec: SpecDocument | null): string {
  if (!spec) return "No active specification. Create one with `/spec <task description>`."
  const doneCount = spec.steps.filter((s) => s.done).length
  const lines = [
    `Spec: ${spec.title} [${spec.status.toUpperCase()}] (${doneCount}/${spec.steps.length} steps done)`,
    `Goal: ${spec.goal}`,
    "",
    "Steps:",
    ...spec.steps.map((s) => `  [${s.done ? "x" : " "}] ${s.index}. ${s.description}`),
  ]
  return lines.join("\n")
}
