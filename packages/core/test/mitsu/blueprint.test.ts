import { describe, expect, test } from "bun:test"
import fs from "fs"
import os from "os"
import path from "path"
import {
  detectBlueprintStack,
  generateBlueprint,
  parseBlueprintCommandArgs,
} from "../../src/mitsu/blueprint.js"

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

describe("Block 3: /blueprint single-shot project scaffolding", () => {
  test("parses idea, --stack, and --force flags and auto-detects stack", () => {
    const parsed = parseBlueprintCommandArgs("billing service --stack python-fastapi --force")
    expect(parsed.idea).toBe("billing service")
    expect(parsed.stack).toBe("python-fastapi")
    expect(parsed.force).toBe(true)

    expect(detectBlueprintStack("fast golang microservice")).toBe("go-fiber")
    expect(detectBlueprintStack("react tailwind landing page")).toBe("react-vite-tailwind")
    expect(detectBlueprintStack("rest api")).toBe("ts-bun-api")
  })

  test("scaffolds working ts-bun-api project with MITSU.md, .env.example, smoke test, and clean /scan", async () => {
    const dir = makeTempDir("mitsu-bp-ts-")
    try {
      const res = await generateBlueprint(dir, "todo api --stack ts-bun-api", { skipVerify: true })
      expect(res.ok).toBe(true)
      expect(res.stack).toBe("ts-bun-api")
      expect(res.scanFindings.length).toBe(0)
      expect(fs.existsSync(path.join(dir, "MITSU.md"))).toBe(true)
      expect(fs.existsSync(path.join(dir, ".env.example"))).toBe(true)
      expect(fs.existsSync(path.join(dir, ".gitignore"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "src/index.ts"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "test/smoke.test.ts"))).toBe(true)
      expect(res.summary).toContain("/live start")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("GUARD blocks scaffolding in non-empty directory unless --force is passed", async () => {
    const dir = makeTempDir("mitsu-bp-guard-")
    try {
      fs.writeFileSync(path.join(dir, "existing.txt"), "do not overwrite\n")

      const blocked = await generateBlueprint(dir, "new api", { skipVerify: true })
      expect(blocked.ok).toBe(false)
      expect(blocked.blockedByGuard).toBe(true)
      expect(blocked.summary).toContain("GUARD")
      expect(fs.existsSync(path.join(dir, "MITSU.md"))).toBe(false)

      const forced = await generateBlueprint(dir, "new api --stack python-fastapi --force", { skipVerify: true })
      expect(forced.ok).toBe(true)
      expect(fs.existsSync(path.join(dir, "MITSU.md"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "app/main.py"))).toBe(true)
      expect(fs.existsSync(path.join(dir, ".env.example"))).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
