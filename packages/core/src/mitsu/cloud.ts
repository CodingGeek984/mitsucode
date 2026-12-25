import fs from "node:fs"
import path from "node:path"
import { addAuditSessionNote } from "./audit-state.js"
import { mergeScanResults } from "./findings-store.js"
import { createFindingId, toPosixPath, type Finding, type FindingSeverity } from "./scanner.js"

export type CloudTargetType = "docker" | "compose" | "k8s" | "tf" | "gha"
export type CloudFilterType = "docker" | "k8s" | "tf" | "gha" | "all"

export interface CloudFinding {
  readonly id: string
  readonly ruleId: string
  readonly cwe: string
  readonly targetType: CloudTargetType
  readonly severity: FindingSeverity
  readonly title: string
  readonly file: string
  readonly line: number
  readonly snippet: string
  readonly fix: string
}

export interface CloudAuditReport {
  readonly scannedDir: string
  readonly filesScanned: number
  readonly findings: readonly CloudFinding[]
  readonly countsBySeverity: Readonly<Record<FindingSeverity, number>>
  readonly countsByType: Readonly<Record<CloudTargetType, number>>
  readonly durationMs: number
}

const IGNORED_DIRS = new Set([".git", "node_modules", ".mitsu", ".mitsucode", "dist", "build", ".next", "target", ".turbo"])
const SEV_RANK: Record<FindingSeverity, number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 }

function detectFileKind(relPosix: string, content: string): CloudTargetType | null {
  const base = path.posix.basename(relPosix).toLowerCase()
  if (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) {
    return "docker"
  }
  if (/^(?:docker-)?compose[^/]*\.ya?ml$/i.test(base)) {
    return "compose"
  }
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(relPosix)) {
    return "gha"
  }
  if (base.endsWith(".tf")) {
    return "tf"
  }
  if ((base.endsWith(".yml") || base.endsWith(".yaml")) && /^\s*apiVersion:\s*\S+/m.test(content) && /^\s*kind:\s*\S+/m.test(content)) {
    return "k8s"
  }
  return null
}

function makeFinding(
  rel: string,
  targetType: CloudTargetType,
  ruleId: string,
  cwe: string,
  severity: FindingSeverity,
  title: string,
  line: number,
  snippet: string,
  fix: string,
): CloudFinding {
  const cleanSnippet = snippet.trim().slice(0, 180)
  return {
    id: createFindingId(rel, ruleId, `${line}:${cleanSnippet}`),
    ruleId,
    cwe,
    targetType,
    severity,
    title,
    file: rel,
    line,
    snippet: cleanSnippet,
    fix,
  }
}

function auditDockerfile(rel: string, lines: readonly string[]): CloudFinding[] {
  const out: CloudFinding[] = []
  let hasUser = false
  let hasHealthcheck = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const ln = i + 1

    if (/^USER\s+(?!root\b|0\b)\S+/i.test(trimmed)) hasUser = true
    if (/^USER\s+(?:root|0)\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "docker", "DOCKER_ROOT_USER", "CWE-250", "HIGH", "Container explicitly switches to root user", ln, trimmed, "Use a non-root user: `USER 10001:10001` or `USER appuser`."))
    }
    if (/^HEALTHCHECK\b/i.test(trimmed)) hasHealthcheck = true

    if (/^FROM\s+\S+:latest\b/i.test(trimmed) || (/^FROM\s+[^\s:@]+(?:\s+AS\s+\S+)?$/i.test(trimmed) && !/^FROM\s+scratch\b/i.test(trimmed))) {
      out.push(makeFinding(rel, "docker", "DOCKER_UNPINNED_IMAGE", "CWE-829", "MEDIUM", "Base image uses :latest or omits pinned version/digest", ln, trimmed, "Pin the base image to an explicit version and SHA-256 digest (`FROM image:1.2.3@sha256:...`)."))
    }
    if (/^ADD\s+https?:\/\//i.test(trimmed)) {
      out.push(makeFinding(rel, "docker", "DOCKER_ADD_URL", "CWE-494", "HIGH", "ADD fetches remote URL without integrity verification", ln, trimmed, "Use `RUN curl -fsSL ...` with SHA-256 checksum verification instead of `ADD http(s)://`."))
    }
    if (/(?:curl|wget)[^|\n]*\|\s*(?:ba)?sh\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "docker", "DOCKER_CURL_PIPE_SH", "CWE-494", "HIGH", "Piping remote script directly into shell without checksum verification", ln, trimmed, "Download the script, verify its SHA-256 checksum, then execute it."))
    }
    if (/^(?:ENV|ARG)\s+[A-Z0-9_]*(?:SECRET|PASSWORD|PASSWD|TOKEN|API_?KEY|PRIVATE_?KEY)[A-Z0-9_]*\s*=\s*(?!\$|\s*$)\S+/i.test(trimmed)) {
      out.push(makeFinding(rel, "docker", "DOCKER_SECRET_IN_ENV", "CWE-798", "CRITICAL", "Hardcoded secret or password in Dockerfile ENV/ARG", ln, trimmed, "Pass secrets at runtime via secret mounts (`--mount=type=secret`) or runtime environment."))
    }
    if (/\bchmod\s+(?:-R\s+)?0?777\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "docker", "DOCKER_CHMOD_777", "CWE-732", "HIGH", "Overly permissive chmod 777 inside Dockerfile", ln, trimmed, "Restrict permissions to least privilege (e.g. `chmod 750` or `chmod 640`)."))
    }
    if (/^EXPOSE\s+(?:.*\s)?22(?:\/tcp)?(?:\s|$)/i.test(trimmed)) {
      out.push(makeFinding(rel, "docker", "DOCKER_EXPOSE_SSH", "CWE-284", "MEDIUM", "Container exposes SSH port 22", ln, trimmed, "Remove `EXPOSE 22` and use `docker exec` / Kubernetes exec instead of running SSHd in containers."))
    }
  }

  if (!hasUser && lines.some((l) => /^\s*FROM\s+/i.test(l))) {
    out.push(makeFinding(rel, "docker", "DOCKER_NO_USER", "CWE-250", "HIGH", "Dockerfile lacks a non-root USER instruction", 1, lines[0] ?? "FROM ...", "Create and switch to a non-root user before CMD/ENTRYPOINT (`USER appuser`)."))
  }
  if (!hasHealthcheck && lines.some((l) => /^\s*FROM\s+/i.test(l))) {
    out.push(makeFinding(rel, "docker", "DOCKER_NO_HEALTHCHECK", "CWE-693", "LOW", "Dockerfile defines no HEALTHCHECK instruction", 1, lines[0] ?? "FROM ...", "Add a `HEALTHCHECK --interval=30s CMD ...` instruction for container liveness monitoring."))
  }
  return out
}

function auditCompose(rel: string, lines: readonly string[]): CloudFinding[] {
  const out: CloudFinding[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const ln = i + 1

    if (/^privileged:\s*true\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "compose", "COMPOSE_PRIVILEGED", "CWE-250", "CRITICAL", "Docker Compose service runs in privileged mode", ln, trimmed, "Remove `privileged: true` and grant only specific required Linux capabilities."))
    }
    if (/^network_mode:\s*["']?host["']?\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "compose", "COMPOSE_HOST_NETWORK", "CWE-668", "HIGH", "Service shares host network namespace (network_mode: host)", ln, trimmed, "Use an isolated bridge network instead of `network_mode: host`."))
    }
    if (/^pid:\s*["']?host["']?\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "compose", "COMPOSE_HOST_PID", "CWE-668", "HIGH", "Service shares host PID namespace (pid: host)", ln, trimmed, "Remove `pid: host` to isolate container processes from the host."))
    }
    if (/\/var\/run\/docker\.sock/i.test(trimmed)) {
      out.push(makeFinding(rel, "compose", "COMPOSE_DOCKER_SOCK", "CWE-250", "CRITICAL", "Docker daemon socket (/var/run/docker.sock) mounted into container", ln, trimmed, "Avoid mounting `/var/run/docker.sock`; use a restricted Docker socket proxy if unavoidable."))
    }
    if (/(?:SYS_ADMIN|NET_ADMIN|\bALL\b)/.test(trimmed) && (i > 0 && /cap_add/i.test(lines.slice(Math.max(0, i - 4), i + 1).join("\n")))) {
      out.push(makeFinding(rel, "compose", "COMPOSE_DANGEROUS_CAP", "CWE-250", "HIGH", "Dangerous Linux capability added in cap_add", ln, trimmed, "Drop `ALL` capabilities (`cap_drop: [ALL]`) and avoid `SYS_ADMIN`/`NET_ADMIN`/`ALL`."))
    }
    if (/["']?0\.0\.0\.0:(?:3306|5432|6379|27017|9200):/i.test(trimmed)) {
      out.push(makeFinding(rel, "compose", "COMPOSE_DB_PUBLIC_PORT", "CWE-668", "HIGH", "Database port bound to all interfaces (0.0.0.0)", ln, trimmed, "Bind database ports to localhost only (`127.0.0.1:5432:5432`) or keep them internal."))
    }
    if (/[- ]\s*(?:POSTGRES_PASSWORD|MYSQL_ROOT_PASSWORD|REDIS_PASSWORD|DB_PASSWORD|API_SECRET|JWT_SECRET)\s*[:=]\s*["']?(?!\$\{)[^"'\s]{4,}/i.test(trimmed)) {
      out.push(makeFinding(rel, "compose", "COMPOSE_HARDCODED_SECRET", "CWE-798", "CRITICAL", "Hardcoded password or secret in docker-compose environment", ln, trimmed, "Reference an environment variable (`${DB_PASSWORD}`) or Docker secrets."))
    }
  }
  return out
}

function auditKubernetes(rel: string, content: string, lines: readonly string[]): CloudFinding[] {
  const out: CloudFinding[] = []
  const isWorkload = /^\s*kind:\s*(?:Pod|Deployment|StatefulSet|DaemonSet|Job|CronJob|ReplicaSet)\b/im.test(content)
  const isRbac = /^\s*kind:\s*(?:Role|ClusterRole)\b/im.test(content)

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const ln = i + 1

    if (/^privileged:\s*true\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "k8s", "K8S_PRIVILEGED", "CWE-250", "CRITICAL", "Kubernetes container runs with privileged: true", ln, trimmed, "Set `securityContext.privileged: false`."))
    }
    if (/^runAsUser:\s*0\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "k8s", "K8S_RUN_AS_ROOT", "CWE-250", "HIGH", "Kubernetes pod/container configured with runAsUser: 0", ln, trimmed, "Set `runAsNonRoot: true` and a non-zero `runAsUser` (e.g. `10001`)."))
    }
    if (/^allowPrivilegeEscalation:\s*true\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "k8s", "K8S_PRIV_ESCALATION", "CWE-269", "HIGH", "Container allows privilege escalation (allowPrivilegeEscalation: true)", ln, trimmed, "Set `securityContext.allowPrivilegeEscalation: false`."))
    }
    if (/^(?:hostNetwork|hostPID|hostIPC):\s*true\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "k8s", "K8S_HOST_NAMESPACE", "CWE-668", "HIGH", "Pod shares host namespace (hostNetwork/hostPID/hostIPC: true)", ln, trimmed, "Remove `hostNetwork`/`hostPID`/`hostIPC: true` unless strictly required for CNI/node agents."))
    }
    if (/^path:\s*["']?(?:\/|\/var\/run\/docker\.sock|\/etc)["']?\s*$/i.test(trimmed) && /hostPath/i.test(lines.slice(Math.max(0, i - 3), i + 1).join("\n"))) {
      out.push(makeFinding(rel, "k8s", "K8S_DANGEROUS_HOSTPATH", "CWE-250", "CRITICAL", "Sensitive hostPath volume mounted (/, /etc, or docker.sock)", ln, trimmed, "Avoid mounting host root or docker.sock; use emptyDir or scoped PersistentVolumeClaims."))
    }
    if (/^automountServiceAccountToken:\s*true\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "k8s", "K8S_AUTOMOUNT_SA_TOKEN", "CWE-269", "MEDIUM", "ServiceAccount token automatically mounted into pod", ln, trimmed, "Set `automountServiceAccountToken: false` when the pod does not call the Kubernetes API."))
    }
    if (isRbac && (/^(?:verbs|resources):\s*\[\s*["']\*["']\s*\]/i.test(trimmed) || /^-\s*["']\*["']\s*$/.test(trimmed))) {
      out.push(makeFinding(rel, "k8s", "K8S_WILDCARD_RBAC", "CWE-269", "CRITICAL", "Overly permissive wildcard ('*') in Kubernetes RBAC Role/ClusterRole", ln, trimmed, "Replace `*` with explicit least-privilege verbs and resource names."))
    }
  }

  if (isWorkload && !/runAsNonRoot:\s*true/i.test(content)) {
    out.push(makeFinding(rel, "k8s", "K8S_NO_RUN_AS_NON_ROOT", "CWE-250", "MEDIUM", "Kubernetes workload does not enforce runAsNonRoot: true", 1, lines[0] ?? "apiVersion:", "Add `securityContext: { runAsNonRoot: true }` at pod or container spec."))
  }
  if (isWorkload && !/resources:[\s\S]*?limits:/i.test(content)) {
    out.push(makeFinding(rel, "k8s", "K8S_NO_RESOURCE_LIMITS", "CWE-770", "LOW", "Kubernetes workload defines no CPU/memory resources.limits", 1, lines[0] ?? "apiVersion:", "Set `resources.limits.cpu` and `resources.limits.memory` to prevent DoS/noisy-neighbor issues."))
  }
  return out
}

function auditTerraform(rel: string, content: string, lines: readonly string[]): CloudFinding[] {
  const out: CloudFinding[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue
    const ln = i + 1

    if (/acl\s*=\s*["']public-read(?:-write)?["']/i.test(trimmed)) {
      out.push(makeFinding(rel, "tf", "TF_S3_PUBLIC_ACL", "CWE-284", "CRITICAL", "Terraform S3 bucket configured with public ACL", ln, trimmed, "Set `acl = \"private\"` and attach an `aws_s3_bucket_public_access_block` resource."))
    }
    if (/block_public_acls\s*=\s*false\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "tf", "TF_S3_PUBLIC_ACCESS_BLOCK_OFF", "CWE-284", "HIGH", "S3 block_public_acls explicitly disabled", ln, trimmed, "Set `block_public_acls = true`, `ignore_public_acls = true`, `restrict_public_buckets = true`."))
    }
    if (/(?:encrypted|storage_encrypted)\s*=\s*false\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "tf", "TF_UNENCRYPTED_STORAGE", "CWE-311", "HIGH", "Encryption at rest explicitly disabled in Terraform resource", ln, trimmed, "Enable encryption at rest (`encrypted = true` / `storage_encrypted = true`)."))
    }
    if (/publicly_accessible\s*=\s*true\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "tf", "TF_DB_PUBLICLY_ACCESSIBLE", "CWE-668", "CRITICAL", "Terraform database resource is publicly accessible", ln, trimmed, "Set `publicly_accessible = false` and place the DB in private subnets."))
    }
    if (/0\.0\.0\.0\/0/.test(trimmed)) {
      const ctx = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 4)).join("\n")
      if (/(?:from_port|to_port)\s*=\s*(?:22|3389|3306|5432|6379|0)\b/.test(ctx)) {
        out.push(makeFinding(rel, "tf", "TF_SG_OPEN_SENSITIVE_PORT", "CWE-284", "CRITICAL", "Security Group exposes sensitive port (22/3389/3306/5432/6379) to 0.0.0.0/0", ln, trimmed, "Restrict `cidr_blocks` to trusted VPN/bastion CIDRs instead of `0.0.0.0/0`."))
      }
    }
    if (/(?:access_key|secret_key|password|token)\s*=\s*["'][A-Za-z0-9/+=_-]{12,}["']/i.test(trimmed) && !/\bvar\.|\blocal\./.test(trimmed)) {
      out.push(makeFinding(rel, "tf", "TF_HARDCODED_CREDENTIAL", "CWE-798", "CRITICAL", "Hardcoded cloud access key or secret in Terraform file", ln, trimmed, "Use Terraform variables (`var.*`) or a secrets manager (AWS Secrets Manager / Vault)."))
    }
  }
  if (/resource\s+["']aws_s3_bucket["']/i.test(content) && !/aws_s3_bucket_public_access_block/i.test(content)) {
    out.push(makeFinding(rel, "tf", "TF_S3_NO_PUBLIC_BLOCK", "CWE-284", "MEDIUM", "aws_s3_bucket lacks aws_s3_bucket_public_access_block in same module", 1, "resource \"aws_s3_bucket\"", "Add an `aws_s3_bucket_public_access_block` resource blocking all public ACLs/policies."))
  }
  return out
}

const UNTRUSTED_GHA_CONTEXT =
  /\$\{\{\s*github\.event\.(?:issue\.title|issue\.body|pull_request\.title|pull_request\.body|pull_request\.head\.ref|pull_request\.head\.label|comment\.body|review\.body|head_commit\.message|discussion\.title|discussion\.body)\s*\}\}/i

function auditGitHubActions(rel: string, content: string, lines: readonly string[]): CloudFinding[] {
  const out: CloudFinding[] = []
  const hasPrTarget = /\bpull_request_target\b/.test(content)
  const hasTopPermissions = /^permissions:/m.test(content)

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const ln = i + 1

    if (UNTRUSTED_GHA_CONTEXT.test(trimmed)) {
      out.push(makeFinding(rel, "gha", "GHA_SCRIPT_INJECTION", "CWE-78", "CRITICAL", "GitHub Actions Script Injection via untrusted github.event.* interpolation", ln, trimmed, "Pass untrusted event values via an `env:` variable and quote `\"$VAR\"` inside `run:`."))
    }
    if (/^permissions:\s*write-all\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "gha", "GHA_PERMISSIONS_WRITE_ALL", "CWE-269", "HIGH", "Workflow grants overly broad `permissions: write-all`", ln, trimmed, "Restrict `permissions:` to minimum required scopes (e.g. `contents: read`)."))
    }
    if (hasPrTarget && /ref:\s*\$\{\{\s*github\.event\.pull_request\.head\.(?:sha|ref)\s*\}\}/i.test(trimmed)) {
      out.push(makeFinding(rel, "gha", "GHA_PR_TARGET_CHECKOUT", "CWE-94", "CRITICAL", "Dangerous `pull_request_target` checks out untrusted PR head code", ln, trimmed, "Use `pull_request` trigger or never checkout/execute untrusted PR head under `pull_request_target`."))
    }
    const usesMatch = /^[-]?\s*uses:\s*["']?([^"'\s#]+)["']?/i.exec(trimmed)
    if (usesMatch) {
      const ref = usesMatch[1]!
      if (!ref.startsWith("./") && !ref.startsWith("docker://") && ref.includes("@")) {
        const tag = ref.split("@")[1] ?? ""
        if (!/^[a-f0-9]{40}$/i.test(tag)) {
          out.push(makeFinding(rel, "gha", "GHA_UNPINNED_ACTION", "CWE-829", "MEDIUM", `Third-party action '${ref}' is not pinned to a 40-char commit SHA`, ln, trimmed, "Pin external actions to a full 40-character commit SHA (`uses: owner/action@<40-hex-sha>`)."))
        }
      }
    }
    if (/(?:echo|printf|printenv)\b.*\$\{\{\s*secrets\./i.test(trimmed)) {
      out.push(makeFinding(rel, "gha", "GHA_SECRET_ECHO", "CWE-532", "HIGH", "Workflow prints secret value inside run step", ln, trimmed, "Never echo `${{ secrets.* }}` values in workflow logs."))
    }
    if (/(?:curl|wget)[^|\n]*\|\s*(?:ba)?sh\b/i.test(trimmed)) {
      out.push(makeFinding(rel, "gha", "GHA_CURL_PIPE_SH", "CWE-494", "HIGH", "Workflow pipes remote script directly into shell", ln, trimmed, "Verify downloaded scripts with SHA-256 checksums before execution."))
    }
  }

  if (!hasTopPermissions) {
    out.push(makeFinding(rel, "gha", "GHA_NO_PERMISSIONS", "CWE-269", "LOW", "GitHub Actions workflow omits top-level `permissions:` block", 1, lines[0] ?? "name:", "Add top-level `permissions: { contents: read }` for least-privilege GITHUB_TOKEN."))
  }
  return out
}

export function runCloudAudit(
  targetDir = process.cwd(),
  options?: {
    readonly type?: CloudFilterType
    readonly minSeverity?: FindingSeverity
    readonly persistFindings?: boolean
    readonly workspaceRoot?: string
  },
): CloudAuditReport {
  const started = Date.now()
  const root = path.resolve(targetDir)
  const filterType = options?.type ?? "all"
  const minSevRank =
    options?.minSeverity && options.minSeverity in SEV_RANK ? SEV_RANK[options.minSeverity] : 1

  const allFindings: CloudFinding[] = []
  const seenIds = new Set<string>()
  let filesScanned = 0

  const walk = (dir: string) => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full)
      } else if (ent.isFile()) {
        const rel = toPosixPath(path.relative(root, full))
        let content: string
        try {
          const st = fs.statSync(full)
          if (st.size === 0 || st.size > 512 * 1024) continue
          content = fs.readFileSync(full, "utf8")
        } catch {
          continue
        }
        const kind = detectFileKind(rel, content)
        if (!kind) continue
        if (filterType !== "all") {
          if (filterType === "docker" && kind !== "docker" && kind !== "compose") continue
          if (filterType !== "docker" && kind !== filterType) continue
        }

        filesScanned++
        const lines = content.split(/\r?\n/)
        const found =
          kind === "docker"
            ? auditDockerfile(rel, lines)
            : kind === "compose"
              ? auditCompose(rel, lines)
              : kind === "k8s"
                ? auditKubernetes(rel, content, lines)
                : kind === "tf"
                  ? auditTerraform(rel, content, lines)
                  : auditGitHubActions(rel, content, lines)

        for (const f of found) {
          if (SEV_RANK[f.severity] < minSevRank) continue
          if (seenIds.has(f.id)) continue
          seenIds.add(f.id)
          allFindings.push(f)
        }
      }
    }
  }

  walk(root)

  const countsBySeverity: Record<FindingSeverity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }
  const countsByType: Record<CloudTargetType, number> = { docker: 0, compose: 0, k8s: 0, tf: 0, gha: 0 }
  for (const f of allFindings) {
    countsBySeverity[f.severity]++
    countsByType[f.targetType]++
  }

  if (options?.persistFindings !== false && allFindings.length > 0) {
    const ws = path.resolve(options?.workspaceRoot ?? root)
    const now = new Date().toISOString()
    const mapped: Finding[] = allFindings.map((f) => ({
      id: f.id,
      ruleId: f.ruleId,
      category: f.targetType === "gha" ? "ci" : "iac",
      severity: f.severity,
      title: `[CLOUD/${f.targetType.toUpperCase()}] ${f.title} (${f.cwe})`,
      description: `${f.title} in ${f.file}:${f.line}`,
      recommendation: f.fix,
      file: f.file,
      lineStart: f.line,
      lineEnd: f.line,
      snippet: f.snippet,
      source: "docker",
      status: "OPEN",
      createdAt: now,
      updatedAt: now,
    }))
    try {
      mergeScanResults(ws, [], mapped, "docker")
      addAuditSessionNote("cloud", `/cloud scanned ${filesScanned} IaC/CI file(s): ${allFindings.length} finding(s)`)
    } catch {
      // ignore persistence errors
    }
  }

  return {
    scannedDir: root,
    filesScanned,
    findings: allFindings,
    countsBySeverity,
    countsByType,
    durationMs: Date.now() - started,
  }
}

export function formatCloudAuditReport(report: CloudAuditReport): string {
  const s = report.countsBySeverity
  const t = report.countsByType
  const lines = [
    `MitsuCode /cloud IaC & CI/CD Audit (${report.filesScanned} file(s) in ${report.durationMs}ms)`,
    `Severity : CRITICAL=${s.CRITICAL} · HIGH=${s.HIGH} · MEDIUM=${s.MEDIUM} · LOW=${s.LOW}`,
    `Targets  : Docker=${t.docker} · Compose=${t.compose} · K8s=${t.k8s} · Terraform=${t.tf} · GHA=${t.gha}`,
    "",
  ]
  if (report.findings.length === 0) {
    lines.push("No IaC or CI/CD misconfigurations detected.")
  } else {
    for (const f of report.findings.slice(0, 35)) {
      lines.push(`  [${f.severity.padEnd(8)}] ${f.ruleId} (${f.cwe}) ${f.file}:${f.line} — ${f.title}`)
      lines.push(`             Fix: ${f.fix}`)
    }
    if (report.findings.length > 35) {
      lines.push(`  ... and ${report.findings.length - 35} more finding(s).`)
    }
  }
  return lines.join("\n")
}
