import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { runStagedOrWorkspaceScan } from "../../../../core/src/mitsu/precommit-hook"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(
  Commands.commands.scan,
  Effect.fn("cli.scan")(function* (input) {
    const dir = Option.getOrElse(input.directory, () => process.cwd())
    const result = runStagedOrWorkspaceScan(dir, { staged: input.staged })
    if (input.json) {
      process.stdout.write(JSON.stringify(result, null, 2) + EOL)
    } else {
      process.stdout.write(result.summary + EOL)
      for (const item of result.findings.slice(0, 25)) {
        process.stdout.write(`  [${item.severity}] ${item.ruleId} ${item.file}:${item.lineStart} — ${item.title}${EOL}`)
      }
    }
    if (!result.ok) {
      process.exitCode = 1
    }
  }),
)
