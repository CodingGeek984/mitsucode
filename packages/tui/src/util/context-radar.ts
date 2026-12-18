import type { ModelInfo, SessionMessageInfo } from "@mitsucode/client"
import {
  computeContextStats,
  type ContextRadarMessage,
  type ContextRadarModelMeta,
  type ContextRadarStats,
} from "@mitsucode/core/mitsu/context-radar"

export function sessionContextRadar(input: {
  readonly messages: ReadonlyArray<SessionMessageInfo>
  readonly models?: ReadonlyArray<ModelInfo>
  readonly activeModel?: { readonly providerID: string; readonly modelID: string }
  readonly boundary?: string
}): { readonly stats: ContextRadarStats; readonly modelLabel: string } {
  const activeMessages: SessionMessageInfo[] = []
  for (const msg of input.messages) {
    if (input.boundary && msg.id === input.boundary) break
    activeMessages.push(msg)
  }

  let lastModelRef = input.activeModel
  const radarMessages: ContextRadarMessage[] = []

  for (const msg of activeMessages) {
    if (msg.type === "user") {
      radarMessages.push({
        role: "user",
        text: msg.text,
      })
      continue
    }
    if (msg.type === "assistant") {
      lastModelRef = { providerID: msg.model.providerID, modelID: msg.model.id }
      const textParts: string[] = []
      const reasoningParts: string[] = []
      const tools: Array<{ name: string; inputText?: string; outputText?: string }> = []

      for (const part of msg.content) {
        if (part.type === "text") {
          textParts.push(part.text)
        } else if (part.type === "reasoning") {
          reasoningParts.push(part.text)
        } else if (part.type === "tool") {
          const inputText =
            part.state.status !== "streaming" ? JSON.stringify(part.state.input ?? {}) : ""
          const outputText =
            part.state.status === "completed"
              ? JSON.stringify(part.state.content ?? "")
              : part.state.status === "error"
                ? JSON.stringify(part.state.error ?? "")
                : ""
          tools.push({ name: part.name, inputText, outputText })
        }
      }

      const usage =
        msg.tokens && msg.tokens.input + msg.tokens.output + msg.tokens.cache.read + msg.tokens.cache.write > 0
          ? {
              inputTokens: msg.tokens.input,
              outputTokens: msg.tokens.output,
              reasoningTokens: msg.tokens.reasoning,
              cacheReadTokens: msg.tokens.cache.read,
              cacheWriteTokens: msg.tokens.cache.write,
            }
          : undefined

      radarMessages.push({
        role: "assistant",
        text: textParts.join("\n"),
        reasoning: reasoningParts.join("\n"),
        tools,
        usage,
      })
    }
  }

  const matchedModel = lastModelRef
    ? input.models?.find((m) => m.providerID === lastModelRef.providerID && m.id === lastModelRef.modelID)
    : undefined

  const modelMeta: ContextRadarModelMeta | undefined = matchedModel
    ? {
        id: matchedModel.id,
        name: matchedModel.name,
        contextLimit: matchedModel.limit?.context,
      }
    : lastModelRef
      ? { id: lastModelRef.modelID, name: lastModelRef.modelID }
      : undefined

  const modelLabel = matchedModel?.name ?? lastModelRef?.modelID ?? "Active model"
  const stats = computeContextStats({ messages: radarMessages }, modelMeta)
  return { stats, modelLabel }
}
