import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export interface KnowledgeTopicInfo {
  readonly id: string
  readonly title: string
  readonly aliases: readonly string[]
  readonly filename: string
}

export const KNOWLEDGE_TOPICS: readonly KnowledgeTopicInfo[] = [
  {
    id: "web-api-security",
    title: "Web & API Security",
    aliases: ["web", "api", "owasp", "cors", "jwt", "headers"],
    filename: "web-api-security.md",
  },
  {
    id: "secure-coding-verification",
    title: "Secure Coding & Verification Tests",
    aliases: ["secure-coding", "verification", "tests", "repro", "regression"],
    filename: "secure-coding-verification.md",
  },
  {
    id: "detection-engineering",
    title: "Detection Engineering (YARA & Sigma)",
    aliases: ["detection", "yara", "sigma", "rules"],
    filename: "detection-engineering.md",
  },
  {
    id: "linux-docker-hardening",
    title: "Linux, Docker & Kubernetes Hardening",
    aliases: ["hardening", "linux", "docker", "k8s", "containers"],
    filename: "linux-docker-hardening.md",
  },
  {
    id: "network-diagnostics",
    title: "Network & DNS Diagnostics",
    aliases: ["network", "dns", "tls", "osint", "spf", "dmarc"],
    filename: "network-diagnostics.md",
  },
]

const cache = new Map<string, string>()

export function resolveKnowledgeDir(overrideDir?: string): string {
  if (overrideDir) return path.resolve(overrideDir)
  const currentFile = fileURLToPath(import.meta.url)
  const candidates = [
    path.resolve(path.dirname(currentFile), "../../../../assets/knowledge"),
    path.resolve(process.cwd(), "assets/knowledge"),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir
  }
  return candidates[0]!
}

export function listKnowledgeTopics(): readonly KnowledgeTopicInfo[] {
  return KNOWLEDGE_TOPICS
}

export function loadKnowledge(
  topic: string,
  overrideDir?: string,
): { readonly ok: boolean; readonly topic?: KnowledgeTopicInfo; readonly content: string } {
  const query = topic.trim().toLowerCase()
  const matched = KNOWLEDGE_TOPICS.find(
    (item) =>
      item.id === query ||
      item.aliases.includes(query) ||
      item.title.toLowerCase().includes(query),
  )

  if (!matched) {
    return {
      ok: false,
      content: `Unknown knowledge topic "${topic}". Available topics: ${KNOWLEDGE_TOPICS.map((t) => t.id).join(", ")}`,
    }
  }

  const dir = resolveKnowledgeDir(overrideDir)
  const filePath = path.join(dir, matched.filename)
  const cacheKey = `${filePath}`
  const cached = cache.get(cacheKey)
  if (cached) {
    return { ok: true, topic: matched, content: cached }
  }

  if (!fs.existsSync(filePath)) {
    return {
      ok: false,
      topic: matched,
      content: `Knowledge pack file not found: ${filePath}`,
    }
  }

  const content = fs.readFileSync(filePath, "utf8")
  cache.set(cacheKey, content)
  return { ok: true, topic: matched, content }
}
