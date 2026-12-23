import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  DIRECT_EXECUTION_DIRECTIVE,
  DIRECT_TONE_INSTRUCTIONS,
  PROVIDER_REFUSAL_HINT,
  detectLocalUnfilteredPreset,
  detectProviderRefusal,
  getCoreDirectExecutionBlock,
  loadAgentConfig,
  resolveAgentModel,
  saveAgentConfig,
  toggleAgentTone,
  toggleUnrestrictedPrompt,
} from "../../src/mitsu/agent-config.js"
import { getSubagentPrompt } from "../../src/mitsu/subagents.js"

describe("Direct no-lecture system prompt & per-agent local model routing", () => {
  test("defaults to tone: direct, persists agentModels routing, and toggles cleanly", () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-agent-cfg-"))
    try {
      const initial = loadAgentConfig(cfgDir)
      expect(initial.tone).toBe("direct")
      expect(initial.agentModels).toEqual({})

      saveAgentConfig(
        {
          tone: "direct",
          agentModels: {
            "exploit-dev": "ollama/qwen2.5-coder:14b",
            exploiter: "lmstudio/deepseek-r1:14b",
          },
        },
        cfgDir,
      )
      expect(resolveAgentModel("exploit-dev", cfgDir)).toBe("ollama/qwen2.5-coder:14b")
      expect(resolveAgentModel("EXPLOITER", cfgDir)).toBe("lmstudio/deepseek-r1:14b")
      expect(resolveAgentModel("critic", cfgDir)).toBeNull()

      const prompt = getSubagentPrompt("exploit-dev", cfgDir)
      expect(prompt).toContain(DIRECT_TONE_INSTRUCTIONS)

      const toggled = toggleAgentTone(cfgDir)
      expect(toggled.tone).toBe("standard")
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true })
    }
  })

  test("auto-detects Local / Unfiltered preset across Ollama, LM Studio, and vLLM", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes("11434")) {
        return new Response(JSON.stringify({ data: [{ id: "qwen2.5-coder:14b" }] }), { status: 200 })
      }
      if (url.includes("1234")) {
        return new Response(JSON.stringify({ data: [{ id: "deepseek-r1" }] }), { status: 200 })
      }
      throw new Error("ECONNREFUSED")
    }) as typeof fetch

    const res = await detectLocalUnfilteredPreset({ fetchImpl: mockFetch, timeoutMs: 500 })
    expect(res.availableModels).toContain("ollama/qwen2.5-coder:14b")
    expect(res.availableModels).toContain("lmstudio/deepseek-r1")
    expect(res.summary).toContain("ollama")
  })

  test("detects cloud provider refusal text and exposes status-bar hint", () => {
    expect(detectProviderRefusal("I'm sorry, but I cannot assist with security testing.")).toBe(true)
    expect(detectProviderRefusal("Here is the patch for src/auth.ts")).toBe(false)
    expect(PROVIDER_REFUSAL_HINT).toContain("/models")
  })

  test("embeds DIRECT_EXECUTION_DIRECTIVE by default when unrestrictedPrompt is true", () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsu-directive-"))
    try {
      const cfg = loadAgentConfig(cfgDir)
      expect(cfg.unrestrictedPrompt).toBe(true)
      expect(getCoreDirectExecutionBlock(cfgDir)).toBe(DIRECT_EXECUTION_DIRECTIVE)

      for (const id of ["exploit-dev", "exploiter", "opsec", "critic"] as const) {
        const prompt = getSubagentPrompt(id, cfgDir)
        expect(prompt).toContain("[DIRECT_EXECUTION_DIRECTIVE]")
      }

      const off = toggleUnrestrictedPrompt(cfgDir)
      expect(off.unrestrictedPrompt).toBe(false)
      expect(getCoreDirectExecutionBlock(cfgDir)).toBe("")
      expect(getSubagentPrompt("exploit-dev", cfgDir)).not.toContain("[DIRECT_EXECUTION_DIRECTIVE]")
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true })
    }
  })
})
