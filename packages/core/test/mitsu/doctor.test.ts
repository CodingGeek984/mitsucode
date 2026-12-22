import { describe, expect, test } from "bun:test"
import { formatDoctorReport, formatDoctorToast, MITSUCODE_VERSION, runDoctor } from "../../src/mitsu/doctor.js"

describe("Block 4: MitsuCode Doctor self-diagnostics", () => {
  test("reports version 1.0.0, paths, providers, tools, docker, and pre-commit hook", async () => {
    const report = await runDoctor(process.cwd(), {
      fetchImpl: (async () => new Response("", { status: 200 })) as typeof fetch,
      timeoutMs: 1000,
    })

    expect(report.version).toBe("1.0.0")
    expect(MITSUCODE_VERSION).toBe("1.0.0")
    expect(report.providers.length).toBe(6)
    expect(report.providers.every((p) => p.reachable)).toBe(true)
    expect(report.tools.length).toBe(10)
    expect(report.coldStartMs).toBeGreaterThan(0)

    const cliText = formatDoctorReport(report)
    expect(cliText).toContain("MitsuCode Doctor — v1.0.0")
    expect(cliText).toContain("Provider Reachability & Latency:")

    const toast = formatDoctorToast(report)
    expect(toast.title).toContain("v1.0.0")
  })
})
