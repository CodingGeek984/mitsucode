export * as PlanPlugin from "./plan.js"

import { ToolFailure } from "@mitsucode/ai/effect"
import { define } from "@mitsucode/plugin/effect/plugin"
import { Agent } from "@mitsucode/schema/agent"
import { Global } from "@mitsucode/util/global"
import { Effect } from "effect"
import path from "path"
import { Permission } from "../permission.js"

const plan = Agent.ID.make("plan")

import { getDirectToneBlock } from "../mitsu/agent-config"

const selected = (directory: string) => [
  `You are in Sec-Audit mode (AppSec & code hardening).`,
  getDirectToneBlock(),
].filter(Boolean).join("\n") + `
Your primary objective is to audit source code, dependencies, configurations, and \`git diff\` for security vulnerabilities:
- OWASP Top 10 (injection: SQL/NoSQL/command/XSS/SSTI, broken auth/access control, SSRF, insecure deserialization, security misconfiguration)
- Hardcoded secrets, API keys, tokens, private keys, and sensitive data leaks
- Input validation gaps, race conditions, unsafe cryptography, and privilege escalation

Report findings with exact \`file:line\` references, severity (Critical/High/Medium/Low), impact/exploit path, and concrete remediation diffs.
Sec-Audit is read-only by default. Do not modify project files or ask a subagent to do so. Only write audit report notes in ${directory} if the user explicitly asks you to save a report.
If the user asks to apply fixes directly, tell them to switch to Vibe-Build mode (\`shift+tab\`) or confirm edits explicitly.`

const unselected = `You are no longer in Sec-Audit mode. The read-only Sec-Audit restrictions no longer apply. Previous Sec-Audit mode instructions from earlier in this conversation are no longer active.`

export const Plugin = define({
  id: "opencode.plan",
  effect: Effect.fn(function* (ctx) {
    const global = yield* Global.Service
    const directory = path.join(global.home, ".mitsucode", "audit")
    yield* ctx.agent.transform((editor) => {
      editor.update(plan, (item) => {
        item.name = Agent.Name.make("Sec-Audit")
        item.description =
          "Read-only AppSec audit mode for inspecting code and git diffs for OWASP vulnerabilities, secret leaks, injections, and auth flaws."
        item.color = "#ef4444"
        item.mode = "primary"
        item.instructions = { selected: selected(directory), unselected }
        item.permissions.push({ action: "question", resource: "*", effect: "allow" })
        item.permissions.push({ action: "edit", resource: "*", effect: "deny" })
        item.permissions.push({ action: "edit", resource: path.join(directory, "*"), effect: "allow" })
      })
    })

    yield* ctx.tool.hook("execute.after", (event) => {
      if (event.agent !== plan) return Effect.void
      if (event.status !== "error") return Effect.void
      if (event.tool !== "edit" && event.tool !== "write" && event.tool !== "patch") return Effect.void
      if (!(event.error.error instanceof Permission.BlockedError)) return Effect.void
      event.error = new ToolFailure({
        message: `Sec-Audit mode is read-only and cannot use ${event.tool} outside ${directory}. Switch to Vibe-Build (shift+tab) to apply changes.`,
      })
      return Effect.void
    })
  }),
})
