import { describe, expect, test } from "bun:test"
import { AIError, HttpContext } from "@mitsucode/ai/effect"
import { ModelRetry } from "@mitsucode/core/model-retry"
import { Agent } from "@mitsucode/schema/agent"
import { Model } from "@mitsucode/schema/model"
import { Provider } from "@mitsucode/core/provider"
import { SessionSchema } from "@mitsucode/core/session/schema"
import { SessionRunnerRetry } from "@mitsucode/core/session/runner/retry"
import { toSessionError } from "@mitsucode/core/session/to-session-error"
import { Clock, Duration, Effect } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new AIError.Timeout({ message: "Timed out", operation: "request" }),
})
const internal = new AIError({ reason: new AIError.Provider({ problem: "internal", message: "internal" }) })
const dnsFailure = new AIError({
  reason: new AIError.Network({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new AIError.Network({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})
const certificate = new AIError({
  reason: new AIError.Network({
    message: "DEPTH_ZERO_SELF_SIGNED_CERT: self signed certificate",
    transport: "http",
    operation: "request",
    code: "DEPTH_ZERO_SELF_SIGNED_CERT",
  }),
})

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: cause.isRetryable,
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after two attempts with 1-2s delays", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const results: Array<{ retry: boolean; delay?: number }> = []
      for (let i = 0; i < 3; i++) {
        const d = yield* policy(input(timeout))
        results.push(d.retry ? { retry: true, delay: d.delay } : { retry: false })
      }
      expect(results.map((r) => r.retry)).toEqual([true, true, false])
      for (const r of results) {
        if (r.delay !== undefined) {
          expect(r.delay).toBeGreaterThanOrEqual(1_000)
          expect(r.delay).toBeLessThanOrEqual(2_000)
        }
      }
    }),
  )

  it.effect("caps transient provider failures at two retries", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 3)).toEqual([true, true, false])
    }),
  )

  it.effect("caps unreachable hosts at two retries with 1-2s delays instead of stalling", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) break
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      const waited = (yield* Clock.currentTimeMillis) - started
      expect(delays.length).toBe(2)
      expect(Math.max(...delays)).toBeLessThanOrEqual(2_000)
      expect(waited).toBeLessThanOrEqual(4_000)
    }),
  )

  it.effect("keeps a refused connection on the two-retry allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 3)).toEqual([true, true, false])
    }),
  )

  it.effect("doesn't retry a certificate failure even when the transport marks it retryable", () =>
    Effect.gen(function* () {
      expect(certificate.isRetryable).toBe(true)
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      expect((yield* policy({ ...input(certificate), retry: true })).retry).toBe(false)
    }),
  )

  it.effect("fails fast with 0 retries on HTTP 429 and quota/credit/free-limit errors", () =>
    Effect.gen(function* () {
      const cases = [
        new AIError({
          reason: new AIError.RateLimit({
            message: "Too many requests",
            http: new HttpContext({ url: "https://api.example.com", status: 429, headers: {} }),
            retryAfterMs: 60_000,
          }),
        }),
        new AIError({
          reason: new AIError.QuotaExceeded({
            message: "Free usage limit reached",
            http: new HttpContext({ url: "https://opencode.ai/zen/v1/responses", status: 429, headers: {} }),
          }),
        }),
        new AIError({
          reason: new AIError.RateLimit({
            message: "You've used today's free messages",
          }),
        }),
        new AIError({
          reason: new AIError.Provider({
            problem: "unknown",
            message: "insufficient_quota: You exceeded your current quota",
          }),
        }),
        new AIError({
          reason: new AIError.Provider({
            problem: "unknown",
            message: "This request requires more credits, or fewer max_tokens.",
          }),
        }),
      ]
      for (const cause of cases) {
        const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
        expect((yield* policy({ ...input(cause), retry: true })).retry).toBe(false)
      }
    }),
  )

  it.effect("adds /models and /connect hint to 429 and quota errors", () =>
    Effect.sync(() => {
      const rateLimit429 = new AIError({
        reason: new AIError.RateLimit({
          message: "Rate limit exceeded",
          http: new HttpContext({ url: "https://api.example.com", status: 429, headers: {} }),
        }),
      })
      const quotaErr = new AIError({
        reason: new AIError.QuotaExceeded({
          message: "This request requires more credits",
        }),
      })
      expect(toSessionError(rateLimit429).message).toContain("/models")
      expect(toSessionError(rateLimit429).message).toContain("/connect")
      expect(toSessionError(quotaErr).message).toContain("/models")
      expect(toSessionError(quotaErr).message).toContain("/connect")
    }),
  )
})

describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new AIError.Network({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })

  test("explains the stale trust store on a certificate failure", () => {
    expect(toSessionError(certificate).message).toContain("opencode service restart")
  })

  test("strips raw multi-line stack traces from provider error messages", () => {
    const leaky = new AIError({
      reason: new AIError.Provider({
        problem: "internal",
        message: "Upstream gateway failed\n    at httpFailure (/path/executor.ts:151:10)\n    at run (/path/llm.ts:99:5)",
      }),
    })
    expect(toSessionError(leaky).message).toBe("Upstream gateway failed")
  })
})
