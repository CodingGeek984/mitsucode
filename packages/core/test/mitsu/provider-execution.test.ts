import { describe, expect, test } from "bun:test"
import {
  AI,
  AIError,
  HttpContext,
  StreamEvent,
  SystemPart,
  type LanguageModel,
  type LLMRequest,
  type ToolDefinition,
} from "@mitsucode/ai/effect"
import { ChatCompletions } from "@mitsucode/ai/apis"
import { Agent } from "@mitsucode/core/agent"
import { Bus } from "@mitsucode/core/bus"
import { Config } from "@mitsucode/core/config"
import { ConfigNormalize } from "@mitsucode/core/config/normalize"
import { Database } from "@mitsucode/core/database/database"
import { AppNodeBuilder } from "@mitsucode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@mitsucode/core/effect/app-node-platform"
import { InstructionDiscovery } from "@mitsucode/core/instruction-discovery"
import { InstructionBuiltIns } from "@mitsucode/core/instructions/builtins"
import { Instructions } from "@mitsucode/core/instructions/index"
import { Location } from "@mitsucode/core/location"
import { McpInstructions } from "@mitsucode/core/mcp/instructions"
import { Model } from "@mitsucode/core/model"
import { Permission } from "@mitsucode/core/permission"
import { Plugin } from "@mitsucode/core/plugin"
import { PluginSupervisor } from "@mitsucode/core/plugin/supervisor"
import { Project } from "@mitsucode/core/project"
import { ProjectTable } from "@mitsucode/core/project/sql"
import { Provider } from "@mitsucode/core/provider"
import { ReferenceInstructions } from "@mitsucode/core/reference/instructions"
import { AbsolutePath } from "@mitsucode/core/schema"
import { Session } from "@mitsucode/core/session"
import { StepFailedError } from "@mitsucode/core/session/error"
import { SessionEvent } from "@mitsucode/core/session/event"
import { SessionInbox } from "@mitsucode/core/session/inbox"
import { SessionMessage } from "@mitsucode/core/session/message"
import { SessionModelTransport } from "@mitsucode/core/session/model-transport"
import { SessionProjector } from "@mitsucode/core/session/projector"
import { SessionRunner } from "@mitsucode/core/session/runner/index"
import { SessionRunnerLLM } from "@mitsucode/core/session/runner/llm"
import { SessionRunnerModel } from "@mitsucode/core/session/runner/model"
import { SessionStore } from "@mitsucode/core/session/store"
import { SkillInstructions } from "@mitsucode/core/skill/instructions"
import { Snapshot } from "@mitsucode/core/snapshot"
import { isTpmLimitError, isTpmOrRequestTooLargeError } from "@mitsucode/core/mitsu/provider-errors"
import {
  applyCompactPayload,
  estimatePayloadTokens,
  filterToolsForMode,
  getTightTpmInputBudget,
} from "@mitsucode/core/mitsu/tool-scoping"
import { LayerNode } from "@mitsucode/util/effect/layer-node"
import { Context, Effect, Layer, Stream } from "effect"
import { languageModel } from "../../../ai/test/lib/model"
import { TestDatabase } from "../lib/database"

function makeModelInfo(
  providerID: string,
  id: string,
  opts?: { tools?: boolean; output?: number; context?: number; status?: "active" | "alpha" | "beta" | "deprecated" },
): Model.Info {
  const base = Model.Info.default(Provider.ID.make(providerID), Model.ID.make(id))
  return {
    ...base,
    status: opts?.status ?? base.status,
    capabilities: {
      ...base.capabilities,
      tools: opts?.tools ?? true,
    },
    limit: {
      ...base.limit,
      context: opts?.context ?? 128_000,
      output: opts?.output ?? 16_384,
    },
  }
}

function runDirectScenario(input: {
  readonly availableModels: Model.Info[]
  readonly primary: { readonly providerID: string; readonly id: string }
  readonly handler: (request: LLMRequest) => Stream.Stream<StreamEvent, AIError>
}) {
  const seenRequests: LLMRequest[] = []
  const testLLM = Layer.succeed(AI.Service, {
    stream: (request: LLMRequest) => {
      seenRequests.push(request)
      return input.handler(request)
    },
  } as unknown as AI.Interface)

  const modelInfos = new Map(input.availableModels.map((m) => [`${m.providerID}/${m.id}`, m]))
  const toResolved = (info: Model.Info): SessionRunnerModel.Resolved => {
    const lm: LanguageModel = languageModel({
      provider: info.providerID,
      id: info.id,
      api: ChatCompletions.with({ baseURL: "https://api.example.com/v1", metadataKey: info.providerID }),
    })
    return SessionRunnerModel.resolved(lm, {
      capabilities: info.capabilities,
      cost: info.cost,
      limit: info.limit,
    })
  }

  const runnerModelLayer = Layer.succeed(SessionRunnerModel.Service, {
    select: (session) =>
      Effect.sync(() => {
        const ref = session.model ?? {
          providerID: Provider.ID.make(input.primary.providerID),
          id: Model.ID.make(input.primary.id),
        }
        const info = modelInfos.get(`${ref.providerID}/${ref.id}`)!
        return { info, variant: undefined }
      }),
    resolve: (session) =>
      Effect.sync(() => {
        const ref = session.model ?? {
          providerID: Provider.ID.make(input.primary.providerID),
          id: Model.ID.make(input.primary.id),
        }
        const info = modelInfos.get(`${ref.providerID}/${ref.id}`)!
        return toResolved(info)
      }),
  })

  const modelsLayer = Layer.mock(Model.Service, {
    get: (p, m) => Effect.succeed(modelInfos.get(`${p}/${m}`)),
    all: () => Effect.succeed(input.availableModels),
    available: () => Effect.succeed(input.availableModels),
    default: () => Effect.succeed(input.availableModels[0]),
    small: () => Effect.undefined,
  })

  const emptyInstructions = Effect.succeed(Instructions.empty)
  const configLayer = Layer.mock(Config.Service, {
    entries: () => Effect.succeed([]),
    compatibility: () => Effect.succeed({ claude: [], agents: [] }),
    changes: () => Stream.never,
  })

  const defaultAgent = Agent.Info.default(Agent.defaultID)
  const agentLayer = Layer.mock(Agent.Service, {
    get: (id) => Effect.succeed(id === Agent.defaultID ? defaultAgent : undefined),
    resolve: () => Effect.succeed(defaultAgent),
    select: () => Effect.succeed({ id: defaultAgent.id, info: defaultAgent }),
    list: () => Effect.succeed([defaultAgent]),
  })

  const appLayer = AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionInbox.node,
      SessionRunnerLLM.node,
    ]),
    [
      TestDatabase.replacement,
      Bus.node.replace(Bus.configured({ persist: true })),
      Agent.node.replace(agentLayer),
      Snapshot.node.replace(Snapshot.noopLayer),
      LayerNodePlatform.aiClient.replace(testLLM),
      SessionRunnerModel.node.replace(runnerModelLayer),
      Model.node.replace(modelsLayer),
      InstructionBuiltIns.node.replace(Layer.mock(InstructionBuiltIns.Service, { load: () => emptyInstructions })),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: true,
          global: true,
          claude: true,
          load: () => emptyInstructions,
        }),
      ),
      SkillInstructions.node.replace(Layer.mock(SkillInstructions.Service, { load: () => emptyInstructions })),
      ReferenceInstructions.node.replace(
        Layer.mock(ReferenceInstructions.Service, { load: () => emptyInstructions }),
      ),
      McpInstructions.node.replace(Layer.mock(McpInstructions.Service, { load: () => emptyInstructions })),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      Permission.node.replace(
        Layer.mock(Permission.Service, {
          pending: () => Effect.succeed([]),
        }),
      ),
      Config.node.replace(configLayer),
      PluginSupervisor.node.replace(Layer.empty),
      Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
      SessionModelTransport.node.replace(
        Layer.mock(SessionModelTransport.Service, {
          context: () => Context.empty(),
          close: () => Effect.void,
        }),
      ),
    ],
  )

  const program = Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const bus = yield* Bus.Service
    const inbox = yield* SessionInbox.Service
    const store = yield* SessionStore.Service
    const runner = yield* SessionRunner.Service
    const sessionID = Session.ID.make("ses_direct_exec")
    const projectID = Project.ID.make("proj_direct")

    yield* db
      .insert(ProjectTable)
      .values({
        id: projectID,
        worktree: AbsolutePath.make("/project"),
        vcs: null,
        name: "direct-test",
        sandboxes: [],
        time_created: Date.now(),
        time_updated: Date.now(),
      })
      .pipe(Effect.orDie)

    yield* bus.publish(SessionEvent.Created, {
      sessionID,
      projectID,
      location: { directory: AbsolutePath.make("/project") },
      slug: "direct-e2e",
      title: "Direct E2E",
      model: Model.Ref.make({
        providerID: Provider.ID.make(input.primary.providerID),
        id: Model.ID.make(input.primary.id),
      }),
      version: "2.0.0",
    })

    yield* inbox.admit({
      id: SessionMessage.ID.create(),
      sessionID,
      item: {
        type: "user",
        payload: { text: "Reply OK." },
        delivery: "queue",
      },
    })

    const drainResult = yield* runner.drain({ sessionID }).pipe(Effect.result)
    const messages = yield* store.context(sessionID)
    return { drainResult, messages, seenRequests }
  })

  return Effect.runPromise(program.pipe(Effect.provide(appLayer)))
}

describe("Direct model execution (no auto-fallback)", () => {
  test("fails immediately on quota error with a single clean error and never calls another model", async () => {
    const models = [
      makeModelInfo("opencode", "big-pickle", { tools: true }),
      makeModelInfo("openrouter", "qwen/qwen3-coder:free", { tools: true }),
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
    ]

    const { drainResult, messages, seenRequests } = await runDirectScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "big-pickle" },
      handler: () =>
        Stream.fail(
          new AIError({
            reason: new AIError.QuotaExceeded({
              message: "Free usage limit reached",
              http: new HttpContext({ url: "https://opencode.ai/zen", status: 429, headers: {} }),
            }),
          }),
        ),
    })

    expect(drainResult._tag).toBe("Failure")
    expect(seenRequests.length).toBe(1)
    expect(`${seenRequests[0].model.provider}/${seenRequests[0].model.id}`).toBe("opencode/big-pickle")

    // No compaction triggered
    expect(messages.find((m) => m.type === "compaction")).toBeUndefined()

    if (drainResult._tag === "Failure") {
      expect(drainResult.failure).toBeInstanceOf(StepFailedError)
      const msg = (drainResult.failure as StepFailedError).error.message
      expect(msg).toContain("opencode/big-pickle")
      expect(msg).toContain("/models")
      expect(msg).toContain("/connect")
      expect(msg).not.toContain("openrouter/qwen/qwen3-coder:free")
      expect(msg).not.toContain("google/gemini-2.5-flash")
    }
  })

  test("fails immediately on 429 rate-limit with a single clean error and never calls another model", async () => {
    const models = [
      makeModelInfo("groq", "llama-3.3-70b-versatile", { tools: true }),
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
    ]

    const { drainResult, messages, seenRequests } = await runDirectScenario({
      availableModels: models,
      primary: { providerID: "groq", id: "llama-3.3-70b-versatile" },
      handler: () =>
        Stream.fail(
          new AIError({
            reason: new AIError.RateLimit({
              message: "Rate limit exceeded",
              http: new HttpContext({ url: "https://api.groq.com/openai/v1", status: 429, headers: {} }),
            }),
          }),
        ),
    })

    expect(drainResult._tag).toBe("Failure")
    expect(seenRequests.length).toBe(1)
    expect(`${seenRequests[0].model.provider}/${seenRequests[0].model.id}`).toBe("groq/llama-3.3-70b-versatile")
    expect(messages.find((m) => m.type === "compaction")).toBeUndefined()

    if (drainResult._tag === "Failure") {
      expect(drainResult.failure).toBeInstanceOf(StepFailedError)
      const msg = (drainResult.failure as StepFailedError).error.message
      expect(msg).toContain("groq/llama-3.3-70b-versatile")
      expect(msg).toContain("/models")
      expect(msg).toContain("/connect")
      expect(msg).not.toContain("google/gemini-2.5-flash")
    }
  })

  test("handles Groq 413 TPM Limit 7000 on first message via compact retry without dead-end Compaction", async () => {
    const models = [
      makeModelInfo("groq", "qwen/qwen3.8-27b", { tools: true }),
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
    ]

    let attempts = 0
    const { drainResult, messages, seenRequests } = await runDirectScenario({
      availableModels: models,
      primary: { providerID: "groq", id: "qwen/qwen3.8-27b" },
      handler: () => {
        attempts++
        if (attempts === 1) {
          return Stream.fail(
            new AIError({
              reason: new AIError.PayloadTooLarge({
                message:
                  "Request too large for model `qwen/qwen3.8-27b` on input tokens per minute (TPM): Limit 7000, Requested 11420",
                http: new HttpContext({ url: "https://api.groq.com/openai/v1", status: 413, headers: {} }),
              }),
            }),
          )
        }
        return Stream.fromIterable([
          StreamEvent.textStart({ id: "t1" }),
          StreamEvent.textDelta({ id: "t1", text: "Recovered on Groq compact retry!" }),
          StreamEvent.textEnd({ id: "t1" }),
          StreamEvent.finish({ reason: "stop", usage: { inputTokens: 1200, outputTokens: 12 } }),
        ])
      },
    })

    expect(drainResult._tag).toBe("Success")
    expect(attempts).toBe(2)
    expect(messages.find((m) => m.type === "compaction")).toBeUndefined()
    expect(seenRequests.map((r) => `${r.model.provider}/${r.model.id}`)).toEqual([
      "groq/qwen/qwen3.8-27b",
      "groq/qwen/qwen3.8-27b",
    ])
  })

  test("ignores legacy fallback / fallbackChain / fallbackModels config keys without validation errors", () => {
    const res = ConfigNormalize.normalize({
      fallback: { enabled: true, models: ["google/gemini-2.5-flash"] },
      fallbackChain: ["opencode/big-pickle", "groq/llama-3.3-70b-versatile"],
      fallbackModels: ["openrouter/qwen/qwen3-coder:free"],
      fallbackEnabled: false,
    })
    expect(res.type).toBe("normalized")
    if (res.type === "normalized") {
      expect(res.diagnostics).toEqual([])
    }
  })

  test("scopes tools by mode: Vibe-Build excludes security/pentest schemas and compact payload stays under 5000 tokens", () => {
    const makeTool = (name: string, descSize = 400): ToolDefinition => ({
      name,
      description: `${name} tool. ${"Detailed usage guidance and examples. ".repeat(Math.ceil(descSize / 36))}`,
      inputSchema: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description: "Target path or expression with extended documentation for parameter handling.",
          },
          options: {
            type: "string",
            description: "Optional flags and structured settings passed to the tool execution layer.",
          },
        },
        required: ["target"],
      },
    })

    const allTools: ToolDefinition[] = [
      makeTool("read"),
      makeTool("edit"),
      makeTool("multi_edit"),
      makeTool("write"),
      makeTool("glob"),
      makeTool("grep"),
      makeTool("shell"),
      makeTool("todowrite"),
      makeTool("question"),
      makeTool("load_knowledge"),
      makeTool("nmap_parse", 900),
      makeTool("nuclei_parse", 900),
      makeTool("ffuf_parse", 900),
      makeTool("sqlmap_parse", 900),
      makeTool("attack_path_suggest", 900),
      makeTool("generate_video", 900),
      makeTool("automation", 900),
    ]

    const vibeTools = filterToolsForMode(allTools, { agentID: "build", recentUserText: "fix the login button" })
    const vibeNames = vibeTools.map((t) => t.name)
    expect(vibeNames).toContain("read")
    expect(vibeNames).toContain("edit")
    expect(vibeNames).toContain("shell")
    expect(vibeNames).not.toContain("nmap_parse")
    expect(vibeNames).not.toContain("nuclei_parse")
    expect(vibeNames).not.toContain("load_knowledge")
    expect(vibeNames).not.toContain("generate_video")

    expect(getTightTpmInputBudget("groq", "qwen/qwen3.8-27b")).toBeLessThanOrEqual(4_500)
    const bloatedSystem = [
      SystemPart.make("You are MitsuCode, a local terminal AI agent."),
      SystemPart.make(`# Workspace Symbol Map (/map — local zero-token index)\n${"src/file.ts: fn:foo@1\n".repeat(400)}`),
      SystemPart.make(`# Project Context (MITSU.md)\n${"Architecture notes and project conventions. ".repeat(150)}`),
      SystemPart.make("[LANGUAGE_POLICY]\nRespond in Russian."),
    ]
    const beforeTokens = estimatePayloadTokens({ system: bloatedSystem, tools: allTools })
    expect(beforeTokens).toBeGreaterThan(6_000)

    const compacted = applyCompactPayload({
      system: bloatedSystem,
      tools: vibeTools,
      agentID: "build",
      targetTokens: 4_500,
    })
    expect(compacted.compacted).toBe(true)
    expect(compacted.estimatedTokens).toBeLessThan(4_500)
    expect(compacted.tools.map((t) => t.name).sort()).toEqual(["edit", "glob", "grep", "read", "shell", "write"])
    expect(compacted.system.some((p) => p.text.includes("[LANGUAGE_POLICY]"))).toBe(true)

    const ultra = applyCompactPayload({
      system: bloatedSystem,
      tools: vibeTools,
      agentID: "build",
      level: "ultra",
    })
    expect(ultra.tools).toEqual([])
    expect(ultra.estimatedTokens).toBeLessThan(400)

    const groqItpm = new AIError({
      reason: new AIError.PayloadTooLarge({
        message: "Request too large for model `qwen/qwen3.8-27b` on ITPM: Limit 7000, Requested 10540",
        http: new HttpContext({ url: "https://api.groq.com/openai/v1/chat/completions", status: 413, headers: {} }),
      }),
    })
    expect(isTpmLimitError(groqItpm)).toBe(true)
    expect(isTpmOrRequestTooLargeError(groqItpm)).toBe(true)
  })
})
