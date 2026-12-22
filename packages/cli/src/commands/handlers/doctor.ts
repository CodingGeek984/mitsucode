import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(
  Commands.commands.doctor,
  Effect.fn("cli.doctor")(function* (input) {
    const startMs = performance.now()
    const dir = Option.getOrElse(input.directory, () => process.cwd())
    const mod = yield* Effect.promise(() => import("../../../../core/src/mitsu/doctor"))
    const report = yield* Effect.promise(() =>
      mod.runDoctor(dir, {
        skipNetwork: input.offline,
        startMs,
      }),
    )
    if (input.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + EOL)
    } else {
      process.stdout.write(mod.formatDoctorReport(report) + EOL)
    }
  }),
)
