export * as MultiEditTool from "./multi-edit.js"

import type { Context } from "@mitsucode/plugin/effect/plugin"
import { ToolFailure } from "@mitsucode/ai/effect"
import { Effect, Schema } from "effect"
import { Flag } from "../../flag.js"
import { Location } from "../../location.js"
import { applyBatchEdits } from "../../mitsu/sprint.js"

export const name = "multi_edit"

export const Input = Schema.Struct({
  edits: Schema.Array(
    Schema.Struct({
      path: Schema.String.annotate({ description: "Relative or workspace-scoped file path to edit" }),
      oldString: Schema.String.annotate({ description: "Exact text to find and replace" }),
      newString: Schema.String.annotate({ description: "Replacement text (must differ from oldString)" }),
      replaceAll: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Replace every occurrence in the file when true; defaults to false.",
      }),
    }),
  ).annotate({ description: "Batch of exact edits to apply across one or more independent files in one turn (max 20)." }),
})

export const Output = Schema.String
export type Output = typeof Output.Type

export const Plugin = {
  id: "opencode.tool.multi_edit",
  effect: Effect.fn("MultiEditTool.Plugin")(function* (ctx: Context) {
    const flags = yield* Flag.Service
    const location = yield* Location.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: flags.current().full_codemode.enabled
            ? {
                codemode: {
                  pinned: true,
                  description:
                    "Apply multiple exact text edits across independent files concurrently in a single turn. Ideal for Hyper-Dev /sprint workflows.",
                },
                permission: "edit",
              }
            : { codemode: false, permission: "edit" },
          description:
            "Applies a batch of exact string edits across one or more independent files in a single turn. Distinct files are edited concurrently with scope checks and automatic checkpointing.",
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.tryPromise({
              try: async () => {
                if (input.edits.length === 0) {
                  throw new ToolFailure({ message: "multi_edit requires at least one edit." })
                }
                if (input.edits.length > 20) {
                  throw new ToolFailure({ message: "multi_edit accepts at most 20 edits per call." })
                }
                const res = await applyBatchEdits(location.directory, input.edits, {
                  turnKey: `${context.sessionID}:${context.messageID}`,
                  mode: String(context.agent) === "plan" ? "Sec-Audit" : "Vibe-Build",
                })
                const lines = res.results.map((item) =>
                  item.ok
                    ? `OK ${item.path} (${item.replacements} replacement${item.replacements === 1 ? "" : "s"})`
                    : `ERR ${item.path}: ${item.error}`,
                )
                if (!res.ok) {
                  throw new ToolFailure({ message: `${res.summary}\n${lines.join("\n")}` })
                }
                return {
                  output: `${res.summary}\n${lines.join("\n")}`,
                }
              },
              catch: (err) =>
                err instanceof ToolFailure
                  ? err
                  : new ToolFailure({
                      message: `multi_edit failed: ${err instanceof Error ? err.message : String(err)}`,
                    }),
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
