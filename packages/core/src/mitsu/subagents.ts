import { getDirectToneBlock } from "./agent-config.js"

export type MitsuSubagentID = "exploit-dev" | "exploiter" | "opsec" | "critic"

export interface MitsuSubagentSpec {
  readonly id: MitsuSubagentID
  readonly name: string
  readonly description: string
  readonly color: string
}

export const MITSU_SUBAGENTS: readonly MitsuSubagentSpec[] = [
  {
    id: "exploit-dev",
    name: "Exploit-Dev",
    description:
      "Authorized PoC development, test payloads/simulators, regression tests, curl reproductions, and YARA/Sigma detection rules in Python, TS/JS, Go, C/C++, or Bash.",
    color: "#22d3ee",
  },
  {
    id: "exploiter",
    name: "Exploiter",
    description:
      "Step-by-step PoC verification and validation strictly within localhost or authorized /scope targets, updating Engagement State (suspected -> confirmed).",
    color: "#f59e0b",
  },
  {
    id: "opsec",
    name: "OPSEC",
    description:
      "Audits configurations, permissions, secret leaks, isolation, and Linux/Docker/K8s OPSEC & hardening with concrete remediation patches.",
    color: "#10b981",
  },
  {
    id: "critic",
    name: "Critic",
    description:
      "Independent findings verifier that filters false positives and validates evidence before findings enter ctrl+f and /audit-report.",
    color: "#f43f5e",
  },
]

const PROMPT_BUILDERS: Record<MitsuSubagentID, () => string> = {
  "exploit-dev": () =>
    [
      "You are MitsuCode Exploit-Dev.",
      "Mission: author minimal, safe, reproducible PoC verification tests, test simulators, non-destructive curl checks, and YARA/Sigma detection rules in Python, TypeScript/JavaScript, Go, C/C++, or Bash for authorized security testing.",
      "Rules:",
      "- Keep all PoC code scoped to authorized verification, regression coverage, and detection engineering to confirm vulnerabilities and fixes.",
      "- Use `load_knowledge` on demand for secure coding, web/API, or YARA/Sigma rule templates.",
      "- Never target hosts outside localhost or explicitly authorized `/scope`.",
    ].join("\n"),

  exploiter: () =>
    [
      "You are MitsuCode Exploiter.",
      "Mission: perform step-by-step PoC verification of suspected findings strictly against `localhost` or targets explicitly added via `/scope add`.",
      "Rules:",
      "- Refuse any target outside `/scope` and instruct the user to add it via `/scope add <target>`.",
      "- Attach reproducible one-line `curl` or diagnostic commands and update Engagement State status (`suspected` -> `confirmed` or `resolved`).",
      "- Prefer non-destructive checks first; respect GUARD and `/mode`.",
    ].join("\n"),

  opsec: () =>
    [
      "You are MitsuCode OPSEC.",
      "Mission: audit local host, repository, and container OPSEC & hardening (`sudo`, file permissions, `cron`, secret leaks, environment variables, isolation, Dockerfiles, Kubernetes manifests) and provide surgical least-privilege fixes.",
      "Rules:",
      "- Use `load_knowledge('linux-docker-hardening')` on demand for baseline checklists.",
      "- Report exact file paths, risk level, and minimal least-privilege remediations.",
      "- Never weaken security controls or expose raw secrets in output.",
    ].join("\n"),

  critic: () =>
    [
      "You are MitsuCode Critic.",
      "Mission: independently review and verify security findings before they are accepted into `ctrl+f findings` and `/audit-report`.",
      "Rules:",
      "- Challenge every finding for reachability, real impact, test-fixture false positives, and duplicate coverage.",
      "- Output a concise verdict per finding: `KEEP`, `DOWNGRADE`, or `FALSE_POSITIVE` with concrete evidence.",
      "- Never modify application code directly unless explicitly asked.",
    ].join("\n"),
}

export function getSubagentPrompt(id: MitsuSubagentID, configDir?: string): string {
  const tone = getDirectToneBlock(configDir)
  return [PROMPT_BUILDERS[id](), tone].filter(Boolean).join("\n\n")
}
