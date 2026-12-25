import { Effect, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"

export default Runtime.handler(
  Commands.commands.upgrade,
  Effect.fn("cli.upgrade")(function* (input) {
    const requestedVersion = Option.getOrUndefined(input.version) ?? Option.getOrUndefined(input.target)
    const { runMitsuSelfUpdate } = yield* Effect.promise(() => import("../../../../core/src/mitsu/updater"))
    const result = yield* Effect.promise(() =>
      runMitsuSelfUpdate({
        checkOnly: input.check,
        requestedVersion,
        force: input.force,
      }),
    )
    console.log(result.message)
    if (!result.ok) {
      process.exitCode = 1
    }
  }),
)
