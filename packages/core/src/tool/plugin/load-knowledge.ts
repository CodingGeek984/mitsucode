export * as LoadKnowledgeTool from "./load-knowledge.js"

import type { Context } from "@mitsucode/plugin/effect/plugin"
import { ToolFailure } from "@mitsucode/ai/effect"
import { Effect, Schema } from "effect"

export const name = "load_knowledge"

export const Input = Schema.Struct({
  topic: Schema.String.annotate({
    description:
      "Knowledge pack topic to load lazily: web-api-security, secure-coding-verification, detection-engineering, linux-docker-hardening, or network-diagnostics.",
  }),
})

export const Output = Schema.String
export type Output = typeof Output.Type

export const Plugin = {
  id: "mitsucode.tool.load_knowledge",
  effect: Effect.fn("LoadKnowledgeTool.Plugin")(function* (ctx: Context) {
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false, permission: "read" },
          description:
            "Lazily loads a compact Markdown security/engineering Knowledge Pack from assets/knowledge/ on demand.",
          input: Input,
          output: Output,
          execute: (input) =>
            Effect.tryPromise({
              try: async () => {
                const mod = await import("../../mitsu/knowledge.js")
                const res = mod.loadKnowledge(input.topic)
                return { output: res.content }
              },
              catch: (err) =>
                new ToolFailure({
                  message: `load_knowledge failed: ${err instanceof Error ? err.message : String(err)}`,
                }),
            }),
        }),
      )
      .pipe(Effect.orDie)
  }),
}
