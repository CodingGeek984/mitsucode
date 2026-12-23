import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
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
import {
  applySafeFallbackLimits,
  buildAutoFallbackChain,
  classifyFallbackReason,
  DEFAULT_QUOTA_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  executeFallbackCommand,
  formatExhaustedFallbackError,
  formatFallbackNotice,
  getFallbackConfig,
  isModelOnCooldown,
  isTpmLimitError,
  isTpmOrRequestTooLargeError,
  markModelCooldown,
  MAX_FALLBACK_MODELS_PER_REQUEST,
  OPENROUTER_FREE_MAX_TOKENS,
  resetFallbackCacheForTests,
  selectNextFallbackModel,
  setFallbackConfig,
  type FallbackModelLike,
} from "@mitsucode/core/mitsu/fallback"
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

describe("mitsu/fallback unit", () => {
  let tmpConfigDir: string

  beforeEach(() => {
    tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-fallback-test-"))
    resetFallbackCacheForTests()
  })

  afterEach(() => {
    resetFallbackCacheForTests()
    fs.rmSync(tmpConfigDir, { recursive: true, force: true })
  })

  test("persists config, supports legacy mitsucode.json fallbackModels, and handles /fallback commands", () => {
    expect(getFallbackConfig(tmpConfigDir)).toEqual({ enabled: true, fallbackModels: [] })

    // Legacy fallbackModels in mitsucode.json is respected when fallback.json does not exist
    fs.writeFileSync(
      path.join(tmpConfigDir, "mitsucode.json"),
      JSON.stringify({ fallbackModels: ["openrouter/qwen/qwen3-coder:free", "google/gemini-2.5-flash"] }),
      "utf8",
    )
    expect(getFallbackConfig(tmpConfigDir).fallbackModels).toEqual([
      "openrouter/qwen/qwen3-coder:free",
      "google/gemini-2.5-flash",
    ])

    // /fallback commands mutate and persist fallback.json
    const addRes = executeFallbackCommand("add groq/llama-3.3-70b-versatile", { configDir: tmpConfigDir })
    expect(addRes.ok).toBe(true)
    expect(addRes.config.fallbackModels).toContain("groq/llama-3.3-70b-versatile")

    const offRes = executeFallbackCommand("off", { configDir: tmpConfigDir })
    expect(offRes.ok).toBe(true)
    expect(offRes.config.enabled).toBe(false)

    const onRes = executeFallbackCommand("on", { configDir: tmpConfigDir })
    expect(onRes.ok).toBe(true)
    expect(onRes.config.enabled).toBe(true)

    const rmRes = executeFallbackCommand("remove groq/llama-3.3-70b-versatile", { configDir: tmpConfigDir })
    expect(rmRes.ok).toBe(true)
    expect(rmRes.config.fallbackModels).not.toContain("groq/llama-3.3-70b-versatile")

    const resetRes = executeFallbackCommand("reset", { configDir: tmpConfigDir })
    expect(resetRes.ok).toBe(true)
    expect(resetRes.config.fallbackModels).toEqual([])
  })

  test("auto-builds safe fallback chain only from authenticated providers and OpenRouter :free tool models", () => {
    const available: FallbackModelLike[] = [
      // Paid OpenRouter model — MUST be excluded from auto-chain
      makeModelInfo("openrouter", "anthropic/claude-sonnet-4", { tools: true, output: 8192 }),
      // Free OpenRouter model WITHOUT tools — MUST be excluded
      makeModelInfo("openrouter", "meta/llama-no-tools:free", { tools: false, output: 8192 }),
      // Free OpenRouter model WITH tools — eligible
      makeModelInfo("openrouter", "qwen/qwen3-coder:free", { tools: true, output: 32_768 }),
      // Google Gemini non-chat image model — excluded
      makeModelInfo("google", "gemini-2.5-flash-image", { tools: true }),
      // Google Gemini chat model — eligible
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
      // Groq whisper — excluded
      makeModelInfo("groq", "whisper-large-v3-turbo", { tools: true }),
      // Groq chat model — eligible
      makeModelInfo("groq", "llama-3.3-70b-versatile", { tools: true }),
    ]

    // Only OPENROUTER_API_KEY and GROQ_API_KEY present (no GEMINI_API_KEY, empty connectedProviders)
    const chain = buildAutoFallbackChain({
      available,
      primary: { providerID: "opencode", id: "gpt-5" },
      env: { OPENROUTER_API_KEY: "sk-or-test", GROQ_API_KEY: "gsk-test" },
      connectedProviders: new Set(),
    })
    expect(chain).toEqual(["openrouter/qwen/qwen3-coder:free", "groq/llama-3.3-70b-versatile"])

    // With GEMINI_API_KEY too, all 3 distinct providers appear in order
    const fullChain = buildAutoFallbackChain({
      available,
      primary: { providerID: "opencode", id: "gpt-5" },
      env: { OPENROUTER_API_KEY: "sk-or-test", GEMINI_API_KEY: "ai-test", GROQ_API_KEY: "gsk-test" },
      connectedProviders: new Set(),
    })
    expect(fullChain).toEqual([
      "openrouter/qwen/qwen3-coder:free",
      "google/gemini-2.5-flash",
      "groq/llama-3.3-70b-versatile",
    ])
  })

  test("applySafeFallbackLimits caps OpenRouter :free output tokens to <= 8192", () => {
    const base = {
      ref: { providerID: "openrouter", id: "qwen/qwen3-coder:free" },
      limit: { context: 128_000, output: 65_536 },
    }
    const capped = applySafeFallbackLimits(base)
    expect(capped.limit.output).toBe(OPENROUTER_FREE_MAX_TOKENS)

    const nonFree = {
      ref: { providerID: "google", id: "gemini-2.5-flash" },
      limit: { context: 1_000_000, output: 65_536 },
    }
    expect(applySafeFallbackLimits(nonFree).limit.output).toBe(65_536)
  })

  test("classifies 429, daily quota, timeout, and 5xx as fallbackable while excluding auth/invalid/cert errors", () => {
    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.RateLimit({
            message: "Too many requests",
            http: new HttpContext({ url: "https://opencode.ai", status: 429, headers: {} }),
          }),
        }),
      ),
    ).toBe("rate-limit")

    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.QuotaExceeded({ message: "Free usage limit reached" }),
        }),
      ),
    ).toBe("quota")

    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.RateLimit({ message: "You've used today's free messages" }),
        }),
      ),
    ).toBe("quota")

    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.Provider({ problem: "unknown", message: "insufficient_quota" }),
        }),
      ),
    ).toBe("quota")

    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.Timeout({ message: "Request timed out", operation: "request" }),
        }),
      ),
    ).toBe("timeout")

    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.Provider({
            problem: "internal",
            message: "Bad Gateway",
            http: new HttpContext({ url: "https://api.example.com", status: 502, headers: {} }),
          }),
        }),
      ),
    ).toBe("5xx")

    // Non-fallbackable errors
    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.Authentication({ message: "Invalid API key" }),
        }),
      ),
    ).toBeUndefined()

    expect(
      classifyFallbackReason(
        new AIError({
          reason: new AIError.Network({
            message: "DEPTH_ZERO_SELF_SIGNED_CERT",
            transport: "http",
            operation: "request",
            code: "DEPTH_ZERO_SELF_SIGNED_CERT",
          }),
        }),
      ),
    ).toBeUndefined()
  })

  test("enforces max 3 models per request (cycle protection) and formats fail-fast summary", () => {
    const available = [
      makeModelInfo("opencode", "primary"),
      makeModelInfo("openrouter", "m1:free"),
      makeModelInfo("google", "gemini-2.5-flash"),
      makeModelInfo("groq", "llama-3.3-70b-versatile"),
    ]
    const config = {
      enabled: true,
      fallbackModels: [
        "opencode/primary", // cycle back to primary
        "openrouter/m1:free",
        "google/gemini-2.5-flash",
        "groq/llama-3.3-70b-versatile",
      ],
    }

    const attempted = new Set<string>(["opencode/primary"])
    const first = selectNextFallbackModel({
      available,
      primary: { providerID: "opencode", id: "primary" },
      attempted,
      config,
    })
    expect(first?.key).toBe("openrouter/m1:free")
    attempted.add(first!.key)

    const second = selectNextFallbackModel({
      available,
      primary: { providerID: "opencode", id: "primary" },
      attempted,
      config,
    })
    expect(second?.key).toBe("google/gemini-2.5-flash")
    attempted.add(second!.key)

    // 3 models attempted already -> MUST stop (never attempt 4th model)
    expect(attempted.size).toBe(MAX_FALLBACK_MODELS_PER_REQUEST)
    const third = selectNextFallbackModel({
      available,
      primary: { providerID: "opencode", id: "primary" },
      attempted,
      config,
    })
    expect(third).toBeUndefined()

    const report = formatExhaustedFallbackError([
      { model: "opencode/primary", reason: "quota", message: "Free usage limit reached" },
      { model: "openrouter/m1:free", reason: "timeout", message: "Request timed out" },
      { model: "google/gemini-2.5-flash", reason: "5xx", message: "Service unavailable" },
    ])
    expect(report).toContain("All fallback models failed (3/3)")
    expect(report).toContain("opencode/primary [quota]")
    expect(report).toContain("openrouter/m1:free [timeout]")
    expect(report).toContain("google/gemini-2.5-flash [5xx]")
    expect(report).toContain("/fallback")
    expect(formatFallbackNotice("google/gemini-2.5-flash", "quota")).toBe(
      "Fallback → google/gemini-2.5-flash (reason: quota)",
    )
  })

  test("classifies Groq TPM / 413 Request too large and OpenRouter Provider returned error accurately", () => {
    const groqTpm = new AIError({
      reason: new AIError.PayloadTooLarge({
        message:
          "Request too large for model `qwen/qwen3.8-27b` in organization `org_test` service tier `on_demand` on input tokens per minute (TPM): Limit 7000, Requested 11420",
        http: new HttpContext({ url: "https://api.groq.com/openai/v1/chat/completions", status: 413, headers: {} }),
      }),
    })
    expect(isTpmLimitError(groqTpm)).toBe(true)
    expect(isTpmOrRequestTooLargeError(groqTpm)).toBe(true)
    expect(classifyFallbackReason(groqTpm)).toBe("tpm")

    const openRouterProviderErr = new AIError({
      reason: new AIError.Provider({
        problem: "unknown",
        message: "Provider returned error",
        http: new HttpContext({ url: "https://openrouter.ai/api/v1/chat/completions", status: 429, headers: {} }),
      }),
    })
    expect(classifyFallbackReason(openRouterProviderErr)).toBe("rate-limit")
  })

  test("prioritizes higher-TPM Groq models, openrouter/free, and backup opencode free models in auto-fallback chain", () => {
    const available: FallbackModelLike[] = [
      makeModelInfo("opencode", "big-pickle", { tools: true }),
      makeModelInfo("opencode", "deepseek-v4.1-flash-free", { tools: true }),
      makeModelInfo("openrouter", "openrouter/free", { tools: true, output: 8_000 }),
      makeModelInfo("openrouter", "google/gemma-4-26b-a4b-it:free", { tools: true, output: 32_768 }),
      makeModelInfo("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free", { tools: true, output: 65_536 }),
      makeModelInfo("groq", "qwen/qwen3.8-27b", { tools: true }),
      makeModelInfo("groq", "openai/gpt-oss-120b", { tools: true }),
      makeModelInfo("groq", "openai/gpt-oss-safeguard-20b", { tools: true }),
    ]

    const chain = buildAutoFallbackChain({
      available,
      primary: { providerID: "opencode", id: "big-pickle" },
      env: { OPENROUTER_API_KEY: "sk-or-test", GROQ_API_KEY: "gsk-test", OPENCODE_API_KEY: "oc-test" },
      connectedProviders: new Set(["openrouter", "groq", "opencode"]),
    })

    // First OpenRouter candidate must be resilient openrouter/free ahead of rate-limited gemma-4-26b
    expect(chain.indexOf("openrouter/openrouter/free")).toBeLessThan(
      chain.indexOf("openrouter/google/gemma-4-26b-a4b-it:free"),
    )
    // First Groq candidate must be higher-TPM openai/gpt-oss-120b ahead of narrow 7000-TPM qwen3.8-27b
    expect(chain.indexOf("groq/openai/gpt-oss-120b")).toBeLessThan(chain.indexOf("groq/qwen/qwen3.8-27b"))
    // Safeguard model must be excluded
    expect(chain).not.toContain("groq/openai/gpt-oss-safeguard-20b")
    // Backup free OpenCode model included
    expect(chain).toContain("opencode/deepseek-v4.1-flash-free")

    // applySafeFallbackLimits also caps openrouter/free
    const cappedAuto = applySafeFallbackLimits({
      ref: { providerID: "openrouter", id: "openrouter/free" },
      limit: { context: 200_000, output: 32_768 },
    })
    expect(cappedAuto.limit.output).toBe(OPENROUTER_FREE_MAX_TOKENS)
  })

  test("tracks temporary in-memory cooldowns for quota and rate-limit failures and skips cooled-down models", () => {
    const now = 1_700_000_000_000
    const available = [
      makeModelInfo("opencode", "big-pickle", { tools: true }),
      makeModelInfo("openrouter", "google/gemma-4-26b-a4b-it:free", { tools: true }),
      makeModelInfo("groq", "openai/gpt-oss-120b", { tools: true }),
    ]
    const config = {
      enabled: true,
      fallbackModels: ["openrouter/google/gemma-4-26b-a4b-it:free", "groq/openai/gpt-oss-120b"],
    }

    markModelCooldown("openrouter/google/gemma-4-26b-a4b-it:free", "rate-limit", now)
    markModelCooldown("opencode/big-pickle", "quota", now)
    expect(isModelOnCooldown("openrouter/google/gemma-4-26b-a4b-it:free", now + 60_000)).toBe(true)
    expect(isModelOnCooldown("opencode/big-pickle", now + 60_000)).toBe(true)

    // selectNextFallbackModel skips the cooled-down gemma model and picks groq directly
    const next = selectNextFallbackModel({
      available,
      primary: { providerID: "opencode", id: "big-pickle" },
      attempted: new Set(["opencode/big-pickle"]),
      config,
      now: now + 60_000,
    })
    expect(next?.key).toBe("groq/openai/gpt-oss-120b")

    // After TTL expires, cooldown clears automatically
    expect(isModelOnCooldown("openrouter/google/gemma-4-26b-a4b-it:free", now + DEFAULT_RATE_LIMIT_COOLDOWN_MS + 1)).toBe(
      false,
    )
    expect(isModelOnCooldown("opencode/big-pickle", now + DEFAULT_QUOTA_COOLDOWN_MS + 1)).toBe(false)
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

    // Vibe-Build (build) excludes security/pentest and heavy non-core tools
    const vibeTools = filterToolsForMode(allTools, { agentID: "build", recentUserText: "fix the login button" })
    const vibeNames = vibeTools.map((t) => t.name)
    expect(vibeNames).toContain("read")
    expect(vibeNames).toContain("edit")
    expect(vibeNames).toContain("shell")
    expect(vibeNames).not.toContain("nmap_parse")
    expect(vibeNames).not.toContain("nuclei_parse")
    expect(vibeNames).not.toContain("ffuf_parse")
    expect(vibeNames).not.toContain("sqlmap_parse")
    expect(vibeNames).not.toContain("attack_path_suggest")
    expect(vibeNames).not.toContain("load_knowledge")
    expect(vibeNames).not.toContain("generate_video")

    // Sec-Audit (plan) and exploit-dev/exploiter/opsec keep security tools
    for (const secAgent of ["plan", "exploit-dev", "exploiter", "opsec"]) {
      const secNames = filterToolsForMode(allTools, { agentID: secAgent }).map((t) => t.name)
      expect(secNames).toContain("nmap_parse")
      expect(secNames).toContain("nuclei_parse")
      expect(secNames).toContain("attack_path_suggest")
      expect(secNames).toContain("load_knowledge")
    }

    // Explicit security command in Vibe-Build enables security tools on demand
    const explicitNames = filterToolsForMode(allTools, {
      agentID: "build",
      recentUserText: "/pentest run nmap_parse on scan.txt",
    }).map((t) => t.name)
    expect(explicitNames).toContain("nmap_parse")
    expect(explicitNames).toContain("load_knowledge")

    // Groq tight TPM budget detection + compact payload reduction (< 5000 tokens from bloated 11k+ input)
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
    const compactSysTokens = estimatePayloadTokens({ system: compacted.system, tools: [] })
    expect(compactSysTokens).toBeLessThanOrEqual(600)
    expect(compacted.tools.map((t) => t.name).sort()).toEqual(["edit", "glob", "grep", "read", "shell", "write"])
    expect(compacted.system.some((p) => p.text.includes("# Workspace Symbol Map"))).toBe(false)
    expect(compacted.system.some((p) => p.text.includes("[LANGUAGE_POLICY]"))).toBe(true)

    // Ultra-compact mode drops heavy tool schemas completely
    const ultra = applyCompactPayload({
      system: bloatedSystem,
      tools: vibeTools,
      agentID: "build",
      level: "ultra",
    })
    expect(ultra.tools).toEqual([])
    expect(ultra.estimatedTokens).toBeLessThan(400)

    // ITPM variant is also recognized as TPM error
    const groqItpm = new AIError({
      reason: new AIError.PayloadTooLarge({
        message: "Request too large for model `qwen/qwen3.8-27b` on ITPM: Limit 7000, Requested 10540",
        http: new HttpContext({ url: "https://api.groq.com/openai/v1/chat/completions", status: 413, headers: {} }),
      }),
    })
    expect(isTpmLimitError(groqItpm)).toBe(true)
    expect(classifyFallbackReason(groqItpm)).toBe("tpm")
  })
})

describe("SessionRunnerLLM seamless auto-fallback integration", () => {
  let tmpConfigDir: string
  let prevConfigDir: string | undefined

  beforeEach(() => {
    tmpConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-fallback-int-"))
    prevConfigDir = process.env.MITSUCODE_CONFIG_DIR
    process.env.MITSUCODE_CONFIG_DIR = tmpConfigDir
    resetFallbackCacheForTests()
  })

  afterEach(() => {
    if (prevConfigDir === undefined) delete process.env.MITSUCODE_CONFIG_DIR
    else process.env.MITSUCODE_CONFIG_DIR = prevConfigDir
    resetFallbackCacheForTests()
    fs.rmSync(tmpConfigDir, { recursive: true, force: true })
  })

  function runFallbackScenario(input: {
    readonly availableModels: Model.Info[]
    readonly primary: { readonly providerID: string; readonly id: string }
    readonly fallbackModels: string[]
    readonly enabled?: boolean
    readonly handler: (request: LLMRequest) => Stream.Stream<StreamEvent, AIError>
  }) {
    setFallbackConfig({ enabled: input.enabled ?? true, fallbackModels: input.fallbackModels }, tmpConfigDir)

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
      const sessionID = Session.ID.make("ses_fallback_e2e")
      const projectID = Project.ID.make("proj_fallback")

      yield* db
        .insert(ProjectTable)
        .values({
          id: projectID,
          worktree: AbsolutePath.make("/project"),
          vcs: null,
          name: "fallback-test",
          sandboxes: [],
          time_created: Date.now(),
          time_updated: Date.now(),
        })
        .pipe(Effect.orDie)

      yield* bus.publish(SessionEvent.Created, {
        sessionID,
        projectID,
        location: { directory: AbsolutePath.make("/project") },
        slug: "fallback-e2e",
        title: "Fallback E2E",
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
          payload: { text: "Remember token ALPHA-42 and reply OK." },
          delivery: "queue",
        },
      })

      const drainResult = yield* runner.drain({ sessionID }).pipe(Effect.result)
      const messages = yield* store.context(sessionID)
      return { drainResult, messages, seenRequests }
    })

    return Effect.runPromise(program.pipe(Effect.provide(appLayer)))
  }

  test("seamlessly falls back on 429/quota keeping full chat context and capping OpenRouter :free maxTokens <= 8192", async () => {
    const models = [
      makeModelInfo("opencode", "zen-free", { tools: true, output: 32_768 }),
      makeModelInfo("openrouter", "qwen/qwen3-coder:free", { tools: true, output: 65_536 }),
    ]

    const { drainResult, messages, seenRequests } = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "zen-free" },
      fallbackModels: ["openrouter/qwen/qwen3-coder:free"],
      handler: (req) => {
        if (req.model.provider === "opencode") {
          return Stream.fail(
            new AIError({
              reason: new AIError.QuotaExceeded({
                message: "Free usage limit reached",
                http: new HttpContext({ url: "https://opencode.ai/zen", status: 429, headers: {} }),
              }),
            }),
          )
        }
        return Stream.fromIterable([
          StreamEvent.textStart({ id: "t1" }),
          StreamEvent.textDelta({ id: "t1", text: "OK from OpenRouter fallback!" }),
          StreamEvent.textEnd({ id: "t1" }),
          StreamEvent.finish({ reason: "stop", usage: { inputTokens: 10, outputTokens: 5 } }),
        ])
      },
    })

    expect(drainResult._tag).toBe("Success")
    expect(seenRequests.length).toBe(2)
    expect(String(seenRequests[0].model.provider)).toBe("opencode")
    expect(String(seenRequests[1].model.provider)).toBe("openrouter")
    expect(String(seenRequests[1].model.id)).toBe("qwen/qwen3-coder:free")
    // Context preserved intact
    expect(JSON.stringify(seenRequests[1].messages)).toContain("ALPHA-42")
    // OpenRouter :free max_tokens safely capped <= 8192
    expect(seenRequests[1].maxTokens).toBeLessThanOrEqual(OPENROUTER_FREE_MAX_TOKENS)

    // Synthetic notice recorded for TUI transparency
    const notice = messages.find(
      (m) => m.type === "synthetic" && m.metadata?.notice === "mitsu.fallback",
    )
    expect(notice).toBeDefined()
    expect(notice?.type === "synthetic" ? notice.description : "").toBe(
      "Fallback → openrouter/qwen/qwen3-coder:free (reason: quota)",
    )

    // Assistant reply came from fallback model
    const assistant = messages.find((m) => m.type === "assistant")
    expect(assistant?.type === "assistant" ? assistant.model.providerID : "").toBe("openrouter")
  })

  test("falls back on timeout and respects max 3 models per request with fail-fast report when all fail", async () => {
    const models = [
      makeModelInfo("opencode", "zen-free", { tools: true }),
      makeModelInfo("openrouter", "qwen/qwen3-coder:free", { tools: true }),
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
      makeModelInfo("groq", "llama-3.3-70b-versatile", { tools: true }),
    ]

    const { drainResult, seenRequests } = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "zen-free" },
      fallbackModels: [
        "opencode/zen-free", // duplicate / cycle attempt
        "openrouter/qwen/qwen3-coder:free",
        "google/gemini-2.5-flash",
        "groq/llama-3.3-70b-versatile", // 4th model — must NEVER be tried
      ],
      handler: (req) => {
        if (req.model.provider === "opencode") {
          return Stream.fail(
            new AIError({
              reason: new AIError.RateLimit({
                message: "You've used today's free messages",
                http: new HttpContext({ url: "https://opencode.ai", status: 429, headers: {} }),
              }),
            }),
          )
        }
        if (req.model.provider === "openrouter") {
          return Stream.fail(
            new AIError({
              reason: new AIError.Provider({
                problem: "unknown",
                message: "insufficient_quota on openrouter",
                http: new HttpContext({ url: "https://openrouter.ai", status: 429, headers: {} }),
              }),
            }),
          )
        }
        return Stream.fail(
          new AIError({
            reason: new AIError.RateLimit({
              message: "Google 429 rate limit",
              http: new HttpContext({ url: "https://generativelanguage.googleapis.com", status: 429, headers: {} }),
            }),
          }),
        )
      },
    })

    expect(drainResult._tag).toBe("Failure")
    const calledModels = seenRequests.map((r) => `${r.model.provider}/${r.model.id}`)
    expect(calledModels).toEqual([
      "opencode/zen-free",
      "openrouter/qwen/qwen3-coder:free",
      "google/gemini-2.5-flash",
    ])
    // 4th model (groq) must NOT be called (strictly max 3 models per request)
    expect(calledModels).not.toContain("groq/llama-3.3-70b-versatile")

    // Fail-fast report names every model and failure reason
    if (drainResult._tag === "Failure") {
      expect(drainResult.failure).toBeInstanceOf(StepFailedError)
      const msg = (drainResult.failure as StepFailedError).error.message
      expect(msg).toContain("All fallback models failed (3/3)")
      expect(msg).toContain("opencode/zen-free [quota]")
      expect(msg).toContain("openrouter/qwen/qwen3-coder:free [quota]")
      expect(msg).toContain("google/gemini-2.5-flash [rate-limit]")
    }
  })

  test("seamlessly falls back after transport timeout retries exhaust on primary", async () => {
    const models = [
      makeModelInfo("opencode", "zen-free", { tools: true }),
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
    ]

    const { drainResult, messages, seenRequests } = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "zen-free" },
      fallbackModels: ["google/gemini-2.5-flash"],
      handler: (req) => {
        if (req.model.provider === "opencode") {
          return Stream.fail(
            new AIError({
              reason: new AIError.Timeout({
                message: "Upstream gateway timed out",
                operation: "request",
              }),
            }),
          )
        }
        return Stream.fromIterable([
          StreamEvent.textStart({ id: "t1" }),
          StreamEvent.textDelta({ id: "t1", text: "Recovered on Gemini after timeout!" }),
          StreamEvent.textEnd({ id: "t1" }),
          StreamEvent.finish({ reason: "stop", usage: { inputTokens: 12, outputTokens: 6 } }),
        ])
      },
    })

    expect(drainResult._tag).toBe("Success")
    // Primary retried 2 times (3 calls total), then fell back seamlessly to Google
    const lastRequest = seenRequests[seenRequests.length - 1]
    expect(String(lastRequest.model.provider)).toBe("google")
    expect(String(lastRequest.model.id)).toBe("gemini-2.5-flash")
    const notice = messages.find(
      (m) => m.type === "synthetic" && m.metadata?.notice === "mitsu.fallback",
    )
    expect(notice?.type === "synthetic" ? notice.description : "").toBe(
      "Fallback → google/gemini-2.5-flash (reason: timeout)",
    )
  })

  test("does not fallback when /fallback off is configured", async () => {
    const models = [
      makeModelInfo("opencode", "zen-free", { tools: true }),
      makeModelInfo("google", "gemini-2.5-flash", { tools: true }),
    ]

    const { drainResult, seenRequests } = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "zen-free" },
      fallbackModels: ["google/gemini-2.5-flash"],
      enabled: false,
      handler: () =>
        Stream.fail(
          new AIError({
            reason: new AIError.QuotaExceeded({ message: "Free usage limit reached" }),
          }),
        ),
    })

    expect(drainResult._tag).toBe("Failure")
    expect(seenRequests.length).toBe(1)
    expect(String(seenRequests[0].model.provider)).toBe("opencode")
  })

  test("handles Groq 413 TPM Limit 7000 on first message via compact retry without dead-end Compaction", async () => {
    const models = [
      makeModelInfo("opencode", "big-pickle", { tools: true }),
      makeModelInfo("openrouter", "google/gemma-4-26b-a4b-it:free", { tools: true }),
      makeModelInfo("groq", "qwen/qwen3.8-27b", { tools: true }),
    ]

    let groqAttempts = 0
    const { drainResult, messages, seenRequests } = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "big-pickle" },
      fallbackModels: ["openrouter/google/gemma-4-26b-a4b-it:free", "groq/qwen/qwen3.8-27b"],
      handler: (req) => {
        if (req.model.provider === "opencode") {
          return Stream.fail(
            new AIError({
              reason: new AIError.QuotaExceeded({
                message: "Free usage limit reached",
                http: new HttpContext({ url: "https://opencode.ai/zen", status: 429, headers: {} }),
              }),
            }),
          )
        }
        if (req.model.provider === "openrouter") {
          return Stream.fail(
            new AIError({
              reason: new AIError.Provider({
                problem: "unknown",
                message: "Provider returned error",
                http: new HttpContext({ url: "https://openrouter.ai/api/v1", status: 429, headers: {} }),
              }),
            }),
          )
        }
        groqAttempts++
        if (groqAttempts === 1) {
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
    expect(groqAttempts).toBe(2)
    // Must NOT have emitted any failed compaction message
    const failedCompaction = messages.find((m) => m.type === "compaction" && m.status === "failed")
    expect(failedCompaction).toBeUndefined()
    // Cooldowns were recorded for the quota & rate-limited slots
    expect(isModelOnCooldown("opencode/big-pickle")).toBe(true)
    expect(isModelOnCooldown("openrouter/google/gemma-4-26b-a4b-it:free")).toBe(true)
    expect(seenRequests.map((r) => `${r.model.provider}/${r.model.id}`)).toEqual([
      "opencode/big-pickle",
      "openrouter/google/gemma-4-26b-a4b-it:free",
      "groq/qwen/qwen3.8-27b",
      "groq/qwen/qwen3.8-27b",
    ])
  })

  test("falls back past Groq 413 TPM error (classified as [tpm], not [unavailable]) and skips cooled-down primary on next turn", async () => {
    const models = [
      makeModelInfo("opencode", "big-pickle", { tools: true }),
      makeModelInfo("groq", "qwen/qwen3.8-27b", { tools: true }),
      makeModelInfo("groq", "openai/gpt-oss-120b", { tools: true }),
    ]

    const { drainResult, messages, seenRequests } = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "big-pickle" },
      fallbackModels: ["groq/qwen/qwen3.8-27b", "groq/openai/gpt-oss-120b"],
      handler: (req) => {
        if (req.model.provider === "opencode") {
          return Stream.fail(
            new AIError({
              reason: new AIError.QuotaExceeded({ message: "Free usage limit reached" }),
            }),
          )
        }
        if (req.model.id === "qwen/qwen3.8-27b") {
          return Stream.fail(
            new AIError({
              reason: new AIError.PayloadTooLarge({
                message: "Request too large on input tokens per minute (TPM): Limit 7000, Requested 11200",
                http: new HttpContext({ url: "https://api.groq.com/openai/v1", status: 413, headers: {} }),
              }),
            }),
          )
        }
        return Stream.fromIterable([
          StreamEvent.textStart({ id: "t1" }),
          StreamEvent.textDelta({ id: "t1", text: "Served by higher-TPM Groq model!" }),
          StreamEvent.textEnd({ id: "t1" }),
          StreamEvent.finish({ reason: "stop", usage: { inputTokens: 1500, outputTokens: 10 } }),
        ])
      },
    })

    expect(drainResult._tag).toBe("Success")
    // No dead-end compaction emitted
    expect(messages.find((m) => m.type === "compaction" && m.status === "failed")).toBeUndefined()
    // Fallback notice to higher-TPM model reports reason: tpm (never unavailable)
    const tpmNotice = messages.find(
      (m) =>
        m.type === "synthetic" &&
        m.metadata?.notice === "mitsu.fallback" &&
        m.metadata?.to === "groq/openai/gpt-oss-120b",
    )
    expect(tpmNotice).toBeDefined()
    expect(tpmNotice?.type === "synthetic" ? tpmNotice.description : "").toBe(
      "Fallback → groq/openai/gpt-oss-120b (reason: tpm)",
    )
    expect(seenRequests.at(-1)?.model.id).toBe("openai/gpt-oss-120b")

    // Next turn: opencode/big-pickle is still on cooldown -> routes directly to fallback without calling big-pickle again
    const secondRun = await runFallbackScenario({
      availableModels: models,
      primary: { providerID: "opencode", id: "big-pickle" },
      fallbackModels: ["groq/openai/gpt-oss-120b"],
      handler: (req) => {
        if (req.model.provider === "opencode") {
          throw new Error("Should not call cooled-down primary model!")
        }
        return Stream.fromIterable([
          StreamEvent.textStart({ id: "t2" }),
          StreamEvent.textDelta({ id: "t2", text: "Direct routed via cooldown!" }),
          StreamEvent.textEnd({ id: "t2" }),
          StreamEvent.finish({ reason: "stop", usage: { inputTokens: 800, outputTokens: 8 } }),
        ])
      },
    })
    expect(secondRun.drainResult._tag).toBe("Success")
    expect(secondRun.seenRequests.map((r) => `${r.model.provider}/${r.model.id}`)).toEqual(["groq/openai/gpt-oss-120b"])
  })
})
