import fs from "fs"
import path from "path"
import { scanFiles, type Finding } from "./scanner.js"
import { runVerification, type VerifyRunResult } from "./verify.js"

export type BlueprintStack =
  | "ts-bun-api"
  | "react-vite-tailwind"
  | "python-fastapi"
  | "go-fiber"
  | "fullstack-react-node"

export const SUPPORTED_BLUEPRINT_STACKS: readonly BlueprintStack[] = [
  "ts-bun-api",
  "react-vite-tailwind",
  "python-fastapi",
  "go-fiber",
  "fullstack-react-node",
]

export interface BlueprintParsedArgs {
  readonly idea: string
  readonly stack?: BlueprintStack
  readonly force: boolean
}

export interface BlueprintResult {
  readonly ok: boolean
  readonly blockedByGuard?: boolean
  readonly stack: BlueprintStack
  readonly createdFiles: readonly string[]
  readonly existingFiles?: readonly string[]
  readonly scanFindings: readonly Finding[]
  readonly verifyResult?: VerifyRunResult
  readonly devCommand: string
  readonly summary: string
}

export function parseBlueprintCommandArgs(input: string): BlueprintParsedArgs {
  let force = false
  let stack: BlueprintStack | undefined
  const tokens = input.trim().split(/\s+/).filter(Boolean)
  const ideaTokens: string[] = []

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (tok === "--force" || tok === "-f") {
      force = true
      continue
    }
    if (tok === "--stack" && tokens[i + 1]) {
      const candidate = tokens[i + 1]!.toLowerCase() as BlueprintStack
      if (SUPPORTED_BLUEPRINT_STACKS.includes(candidate)) {
        stack = candidate
      }
      i++
      continue
    }
    if (tok.startsWith("--stack=")) {
      const candidate = tok.slice("--stack=".length).toLowerCase() as BlueprintStack
      if (SUPPORTED_BLUEPRINT_STACKS.includes(candidate)) {
        stack = candidate
      }
      continue
    }
    ideaTokens.push(tok)
  }

  return {
    idea: ideaTokens.join(" ").trim() || "starter app",
    stack,
    force,
  }
}

export function detectBlueprintStack(idea: string, explicit?: BlueprintStack): BlueprintStack {
  if (explicit && SUPPORTED_BLUEPRINT_STACKS.includes(explicit)) return explicit
  const lower = idea.toLowerCase()
  if (/\b(fastapi|python|uvicorn|pydantic|ml|ai service)\b/.test(lower)) return "python-fastapi"
  if (/\b(go|golang|fiber|microservice)\b/.test(lower)) return "go-fiber"
  if (/\b(fullstack|full-stack|saas|dashboard.*api|react.*node)\b/.test(lower)) return "fullstack-react-node"
  if (/\b(react|vite|tailwind|landing|frontend|ui|spa)\b/.test(lower)) return "react-vite-tailwind"
  return "ts-bun-api"
}

function slugifyProjectName(idea: string): string {
  const slug = idea
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  return slug || "mitsu-app"
}

function buildFilesForStack(stack: BlueprintStack, idea: string): {
  devCommand: string
  files: Record<string, string>
} {
  const name = slugifyProjectName(idea)
  const commonGitignore = [
    "node_modules/",
    "dist/",
    ".env",
    ".env.local",
    "__pycache__/",
    ".venv/",
    "*.log",
    ".mitsu/worktrees/",
    "",
  ].join("\n")

  const envExample = [
    "# Copy to .env and fill in values",
    "PORT=3000",
    "NODE_ENV=development",
    "APP_NAME=" + name,
    "",
  ].join("\n")

  if (stack === "python-fastapi") {
    const devCommand = "uvicorn app.main:app --reload --port 8000"
    return {
      devCommand,
      files: {
        ".gitignore": commonGitignore,
        ".env.example": "PORT=8000\nAPP_ENV=development\n",
        "MITSU.md": `# ${name}\n\nIdea: ${idea}\nStack: ${stack}\nDEV_CMD: \`${devCommand}\`\n`,
        "pyproject.toml": `[project]\nname = "${name}"\nversion = "0.1.0"\ndependencies = ["fastapi>=0.115.0", "uvicorn>=0.30.0"]\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n`,
        "app/__init__.py": "",
        "app/main.py": `from fastapi import FastAPI\n\napp = FastAPI(title="${name}")\n\n\n@app.get("/health")\ndef health() -> dict[str, str]:\n    return {"status": "ok", "app": "${name}"}\n`,
        "tests/test_smoke.py": `from app.main import health\n\n\ndef test_health_smoke() -> None:\n    res = health()\n    assert res["status"] == "ok"\n`,
      },
    }
  }

  if (stack === "go-fiber") {
    const devCommand = "go run ."
    return {
      devCommand,
      files: {
        ".gitignore": commonGitignore,
        ".env.example": "PORT=3000\nGO_ENV=development\n",
        "MITSU.md": `# ${name}\n\nIdea: ${idea}\nStack: ${stack}\nDEV_CMD: \`${devCommand}\`\n`,
        "go.mod": `module ${name}\n\ngo 1.22\n`,
        "main.go": `package main\n\nimport (\n\t"encoding/json"\n\t"log"\n\t"net/http"\n\t"os"\n)\n\nfunc healthHandler(w http.ResponseWriter, _ *http.Request) {\n\tw.Header().Set("Content-Type", "application/json")\n\t_ = json.NewEncoder(w).Encode(map[string]string{"status": "ok", "app": "${name}"})\n}\n\nfunc main() {\n\tport := os.Getenv("PORT")\n\tif port == "" {\n\t\tport = "3000"\n\t}\n\thttp.HandleFunc("/health", healthHandler)\n\tlog.Printf("Listening on http://localhost:%s", port)\n\tlog.Fatal(http.ListenAndServe(":"+port, nil))\n}\n`,
        "main_test.go": `package main\n\nimport (\n\t"net/http"\n\t"net/http/httptest"\n\t"testing"\n)\n\nfunc TestHealthSmoke(t *testing.T) {\n\treq := httptest.NewRequest(http.MethodGet, "/health", nil)\n\trec := httptest.NewRecorder()\n\thealthHandler(rec, req)\n\tif rec.Code != http.StatusOK {\n\t\tt.Fatalf("expected 200, got %d", rec.Code)\n\t}\n}\n`,
      },
    }
  }

  if (stack === "react-vite-tailwind") {
    const devCommand = "bun run dev"
    return {
      devCommand,
      files: {
        ".gitignore": commonGitignore,
        ".env.example": envExample,
        "MITSU.md": `# ${name}\n\nIdea: ${idea}\nStack: ${stack}\nDEV_CMD: \`${devCommand}\`\n`,
        "package.json": JSON.stringify(
          {
            name,
            version: "0.1.0",
            private: true,
            type: "module",
            scripts: { dev: "vite", build: "vite build", test: "bun test" },
            dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
            devDependencies: { vite: "^6.0.0", tailwindcss: "^4.0.0", typescript: "^5.7.0" },
          },
          null,
          2,
        ) + "\n",
        "index.html": `<!doctype html>\n<html lang="en">\n  <head><meta charset="UTF-8" /><title>${name}</title></head>\n  <body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n`,
        "src/App.tsx": `export function App() {\n  return (\n    <main className="min-h-screen p-8">\n      <h1 className="text-2xl font-bold">${name}</h1>\n      <p>${idea}</p>\n    </main>\n  )\n}\n`,
        "src/main.tsx": `import { createRoot } from "react-dom/client"\nimport { App } from "./App"\n\nconst root = document.getElementById("root")\nif (root) createRoot(root).render(<App />)\n`,
        "test/smoke.test.ts": `import { expect, test } from "bun:test"\n\ntest("blueprint smoke test", () => {\n  expect("${name}".length).toBeGreaterThan(0)\n})\n`,
      },
    }
  }

  if (stack === "fullstack-react-node") {
    const devCommand = "bun run dev"
    return {
      devCommand,
      files: {
        ".gitignore": commonGitignore,
        ".env.example": envExample,
        "MITSU.md": `# ${name}\n\nIdea: ${idea}\nStack: ${stack}\nDEV_CMD: \`${devCommand}\`\n`,
        "package.json": JSON.stringify(
          {
            name,
            version: "0.1.0",
            private: true,
            type: "module",
            scripts: { dev: "bun run server/index.ts", test: "bun test" },
          },
          null,
          2,
        ) + "\n",
        "server/index.ts": `export function createHealthResponse() {\n  return { status: "ok", app: "${name}" }\n}\n\nif (import.meta.main) {\n  const port = Number(process.env.PORT ?? 3000)\n  Bun.serve({\n    port,\n    fetch(req) {\n      const url = new URL(req.url)\n      if (url.pathname === "/api/health") return Response.json(createHealthResponse())\n      return new Response("<h1>${name}</h1>", { headers: { "content-type": "text/html" } })\n    },\n  })\n  console.log(\`Listening on http://localhost:\${port}\`)\n}\n`,
        "web/App.tsx": `export function App() {\n  return <main><h1>${name}</h1></main>\n}\n`,
        "test/smoke.test.ts": `import { expect, test } from "bun:test"\nimport { createHealthResponse } from "../server/index"\n\ntest("fullstack health smoke", () => {\n  expect(createHealthResponse().status).toBe("ok")\n})\n`,
      },
    }
  }

  // Default: ts-bun-api
  const devCommand = "bun run dev"
  return {
    devCommand,
    files: {
      ".gitignore": commonGitignore,
      ".env.example": envExample,
      "MITSU.md": `# ${name}\n\nIdea: ${idea}\nStack: ${stack}\nDEV_CMD: \`${devCommand}\`\n`,
      "package.json": JSON.stringify(
        {
          name,
          version: "0.1.0",
          private: true,
          type: "module",
          scripts: { dev: "bun --watch src/index.ts", start: "bun src/index.ts", test: "bun test" },
        },
        null,
        2,
      ) + "\n",
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            target: "ESNext",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            noEmit: true,
          },
        },
        null,
        2,
      ) + "\n",
      "src/index.ts": `export function handleHealth() {\n  return { status: "ok", app: "${name}" }\n}\n\nif (import.meta.main) {\n  const port = Number(process.env.PORT ?? 3000)\n  Bun.serve({\n    port,\n    fetch(req) {\n      const url = new URL(req.url)\n      if (url.pathname === "/health") return Response.json(handleHealth())\n      return Response.json({ message: "${name} ready" })\n    },\n  })\n  console.log(\`Listening on http://localhost:\${port}\`)\n}\n`,
      "test/smoke.test.ts": `import { expect, test } from "bun:test"\nimport { handleHealth } from "../src/index"\n\ntest("api health smoke", () => {\n  expect(handleHealth().status).toBe("ok")\n})\n`,
    },
  }
}

export async function generateBlueprint(
  targetDir: string,
  input: string,
  options: { readonly skipVerify?: boolean } = {},
): Promise<BlueprintResult> {
  const root = path.resolve(targetDir)
  const parsed = parseBlueprintCommandArgs(input)
  const stack = detectBlueprintStack(parsed.idea, parsed.stack)
  const { devCommand, files } = buildFilesForStack(stack, parsed.idea)

  fs.mkdirSync(root, { recursive: true })

  // GUARD protection: refuse to overwrite existing files in non-empty directory without --force
  const existingEntries = fs
    .readdirSync(root)
    .filter((entry) => entry !== ".git" && entry !== ".mitsu" && entry !== ".DS_Store")

  if (existingEntries.length > 0 && !parsed.force) {
    return {
      ok: false,
      blockedByGuard: true,
      stack,
      createdFiles: [],
      existingFiles: existingEntries,
      scanFindings: [],
      devCommand,
      summary: `GUARD: Directory is not empty (${existingEntries.length} item(s) found). Re-run with --force to allow scaffolding.`,
    }
  }

  const createdFiles: string[] = []
  const absCreatedFiles: string[] = []

  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, relPath)
    fs.mkdirSync(path.dirname(absPath), { recursive: true })
    fs.writeFileSync(absPath, content, "utf8")
    createdFiles.push(relPath)
    absCreatedFiles.push(absPath)
  }

  // Zero-token local /scan on generated files
  const scanFindings = scanFiles(root, absCreatedFiles)

  let verifyResult: VerifyRunResult | undefined
  if (!options.skipVerify) {
    verifyResult = await runVerification(root)
  }

  const summary = [
    `Blueprint created (${stack}): ${createdFiles.length} files`,
    `Local /scan: ${scanFindings.length === 0 ? "clean (0 findings)" : `${scanFindings.length} finding(s)`}`,
    verifyResult ? `/verify: ${verifyResult.ok ? "PASS" : "FAIL"}` : "/verify: skipped",
    `Run: ${devCommand}  (or /live start)`,
  ].join(" | ")

  return {
    ok: true,
    stack,
    createdFiles,
    scanFindings,
    verifyResult,
    devCommand,
    summary,
  }
}
