import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { App } from "@mitsucode/core/app"
import { formatDoctorReport, MITSUCODE_VERSION, runDoctor } from "@mitsucode/core/mitsu/doctor"
import {
  compareSemver,
  DEFAULT_UPSTREAM_OPENCODE_VERSION,
  fetchWithOutdatedVersionRetry,
  getUpstreamProtocolVersion,
  isOutdatedOpenCodeVersionError,
  normalizeSemver,
  readUpstreamVersionCache,
  refreshUpstreamProtocolVersion,
  resetUpstreamProtocolVersionState,
  UPSTREAM_VERSION_TTL_MS,
  writeUpstreamVersionCache,
} from "@mitsucode/core/mitsu/upstream-protocol-version"

let tmpDir: string
let cachePath: string

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mitsucode-upstream-ver-"))
  cachePath = path.join(tmpDir, "upstream-version.json")
  resetUpstreamProtocolVersionState()
})

afterEach(() => {
  resetUpstreamProtocolVersionState()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe("upstream-protocol-version", () => {
  test("semver normalization and comparison", () => {
    expect(normalizeSemver("v2.6.7")).toBe("2.6.7")
    expect(normalizeSemver(" 2.7.0-beta.1 ")).toBe("2.7.0-beta.1")
    expect(normalizeSemver("not-a-version")).toBeUndefined()

    expect(compareSemver("2.7.0", "2.6.7")).toBe(1)
    expect(compareSemver("2.6.7", "2.6.7")).toBe(0)
    expect(compareSemver("2.5.1", "2.6.7")).toBe(-1)
    expect(compareSemver("2.7.0", "2.7.0-beta.1")).toBe(1)
    expect(compareSemver("3.0.0", "2.99.99")).toBe(1)
  })

  test("reads and writes cache and ignores corrupted files", () => {
    expect(readUpstreamVersionCache(cachePath)).toBeUndefined()

    writeUpstreamVersionCache({ version: "2.8.1", checkedAt: 1_700_000_000_000 }, cachePath)
    expect(readUpstreamVersionCache(cachePath)).toEqual({
      version: "2.8.1",
      checkedAt: 1_700_000_000_000,
    })

    fs.writeFileSync(cachePath, "{invalid json", "utf8")
    expect(readUpstreamVersionCache(cachePath)).toBeUndefined()
  })

  test("respects 6-hour TTL and skips network when cache is fresh", async () => {
    const now = 1_700_000_000_000
    writeUpstreamVersionCache({ version: "2.7.5", checkedAt: now - 60_000 }, cachePath)

    let fetchCalls = 0
    const mockFetch = (async () => {
      fetchCalls++
      return Response.json({ version: "2.9.0" })
    }) as unknown as typeof fetch

    const info = await refreshUpstreamProtocolVersion({
      cachePath,
      fetchImpl: mockFetch,
      now: () => now,
    })

    expect(fetchCalls).toBe(0)
    expect(info.version).toBe("2.7.5")
    expect(info.source).toBe("cached")

    // Once TTL expires, it fetches and upgrades
    const afterTtl = await refreshUpstreamProtocolVersion({
      cachePath,
      fetchImpl: mockFetch,
      now: () => now + UPSTREAM_VERSION_TTL_MS + 1,
    })
    expect(fetchCalls).toBe(1)
    expect(afterTtl.version).toBe("2.9.0")
    expect(afterTtl.source).toBe("live")
    expect(readUpstreamVersionCache(cachePath)?.version).toBe("2.9.0")
  })

  test("falls back to GitHub Releases when npm fails, and never downgrades", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("registry.npmjs.org")) {
        throw new Error("npm unreachable")
      }
      if (url.includes("api.github.com")) {
        return Response.json({ tag_name: "v2.8.0" })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    const upgraded = await refreshUpstreamProtocolVersion({
      cachePath,
      fetchImpl: mockFetch,
      now: () => 1_700_000_000_000,
    })
    expect(upgraded.version).toBe("2.8.0")
    expect(upgraded.source).toBe("live")

    // Older registry response must not downgrade current version
    const olderFetch = (async () => Response.json({ version: "2.1.0" })) as unknown as typeof fetch
    const afterOlder = await refreshUpstreamProtocolVersion({
      force: true,
      cachePath,
      fetchImpl: olderFetch,
      now: () => 1_700_000_100_000,
    })
    expect(afterOlder.version).toBe("2.8.0")
  })

  test("uses built-in fallback when offline and cache is empty", async () => {
    const offlineFetch = (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch

    const info = await refreshUpstreamProtocolVersion({
      cachePath,
      fetchImpl: offlineFetch,
      now: () => 1_700_000_000_000,
    })
    expect(info.version).toBe(DEFAULT_UPSTREAM_OPENCODE_VERSION)
    expect(info.source).toBe("fallback")
    expect(getUpstreamProtocolVersion(cachePath)).toBe(DEFAULT_UPSTREAM_OPENCODE_VERSION)
  })

  test("reactive retry refreshes ignoring TTL and retries exactly once on outdated error", async () => {
    const now = 1_700_000_000_000
    // Seed a fresh cache with an older-than-gateway version so TTL would normally block refresh
    writeUpstreamVersionCache({ version: "2.6.7", checkedAt: now - 1_000 }, cachePath)
    resetUpstreamProtocolVersionState({ version: "2.6.7", source: "cached", checkedAt: now - 1_000, initialized: true })

    expect(isOutdatedOpenCodeVersionError("Error: Update OpenCode to the latest version to use free models.")).toBe(true)
    expect(isOutdatedOpenCodeVersionError("Internal Server Error")).toBe(false)

    const seenUserAgents: string[] = []
    let gatewayCalls = 0
    let registryCalls = 0

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("registry.npmjs.org/@opencode/cli")) {
        registryCalls++
        return Response.json({ version: "2.9.9" })
      }
      gatewayCalls++
      const headers = new Headers(init?.headers)
      seenUserAgents.push(headers.get("User-Agent") ?? "")
      if (gatewayCalls === 1) {
        return Response.json(
          { error: { message: "Update OpenCode to the latest version to use free models." } },
          { status: 400 },
        )
      }
      return Response.json({ ok: true }, { status: 200 })
    }) as unknown as typeof fetch

    const res = await fetchWithOutdatedVersionRetry(
      "https://opencode.ai/inference/openai/v1/chat/completions",
      (protocolVersion) => ({
        method: "POST",
        headers: { "User-Agent": `opencode/latest/${protocolVersion}/cli` },
      }),
      {
        fetchImpl: mockFetch,
        syncOptions: { cachePath, fetchImpl: mockFetch, now: () => now },
      },
    )

    expect(res.status).toBe(200)
    expect(gatewayCalls).toBe(2)
    expect(registryCalls).toBe(1)
    expect(seenUserAgents).toEqual(["opencode/latest/2.6.7/cli", "opencode/latest/2.9.9/cli"])
    // App.useragent dynamically reflects the refreshed version while MitsuCode branding stays 1.0.0
    expect(App.useragent(App.make({ name: "cli", version: "1.0.0", channel: "local" }))).toBe("opencode/latest/2.9.9/cli")
    expect(MITSUCODE_VERSION).toBe("1.0.0")
  })

  test("reactive retry never loops if gateway keeps returning outdated error", async () => {
    let gatewayCalls = 0
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes("registry.npmjs.org")) {
        return Response.json({ version: "2.9.9" })
      }
      gatewayCalls++
      return Response.json(
        { error: { message: "Update OpenCode to the latest version to use free models." } },
        { status: 400 },
      )
    }) as unknown as typeof fetch

    const res = await fetchWithOutdatedVersionRetry(
      "https://opencode.ai/inference/openai/v1/chat/completions",
      (v) => ({ method: "POST", headers: { "User-Agent": `opencode/latest/${v}/cli` } }),
      { fetchImpl: mockFetch, syncOptions: { cachePath, fetchImpl: mockFetch } },
    )

    expect(res.status).toBe(400)
    expect(gatewayCalls).toBe(2)
  })

  test("doctor report displays OpenCode protocol version without changing MitsuCode 1.0.0", async () => {
    const report = await runDoctor(tmpDir, { skipNetwork: true })
    const formatted = formatDoctorReport(report)
    expect(report.version).toBe("1.0.0")
    expect(formatted).toContain(`OpenCode protocol version: ${report.opencodeProtocol.version} (${report.opencodeProtocol.source})`)
    expect(formatted).toContain("Version        : 1.0.0")
  })
})
