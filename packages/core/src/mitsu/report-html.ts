import fs from "node:fs"
import path from "node:path"
import { loadAuditState, type AuditState } from "./audit-state.js"
import { loadFindings } from "./findings-store.js"
import { calculateRiskScore, formatFindingSourceTag } from "./report.js"
import { maskSecret, type Finding, type FindingSeverity } from "./scanner.js"

export type HtmlReportTheme = "dark" | "light"

export interface HtmlReportOptions {
  readonly outputPath?: string
  readonly title?: string
  readonly client?: string
  readonly theme?: HtmlReportTheme
  readonly redactSecrets?: boolean
  readonly findings?: readonly Finding[]
  readonly auditState?: AuditState
}

export interface HtmlReportResult {
  readonly filePath: string
  readonly html: string
  readonly riskScore: number
  readonly totalFindings: number
  readonly message: string
}

const SECRET_REDACT_RE =
  /(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{25,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{25,}|Bearer\s+[A-Za-z0-9\-._~+/]+=*|(?:password|passwd|secret|token|api_?key)\s*[:=]\s*[^\s"'&;]{4,})/gi

export function escapeHtml(raw: string): string {
  return String(raw)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

/**
 * Safely serializes JSON for embedding inside a `<script type="application/json">` tag
 * so `</script>`, `<!--`, and HTML tags can NEVER break out or execute.
 */
export function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
}

function maybeRedact(text: string, redact: boolean): string {
  if (!redact) return text
  return maskSecret(text).replace(SECRET_REDACT_RE, "[REDACTED]")
}

function buildDonutSvg(counts: Record<FindingSeverity, number>): string {
  const total = counts.CRITICAL + counts.HIGH + counts.MEDIUM + counts.LOW
  const colors: Record<FindingSeverity, string> = {
    CRITICAL: "#E11D48",
    HIGH: "#F97316",
    MEDIUM: "#EAB308",
    LOW: "#38BDF8",
  }
  const r = 56
  const cx = 75
  const cy = 75
  const circ = 2 * Math.PI * r
  let offset = 0
  const segments: string[] = []

  if (total === 0) {
    segments.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#27272A" stroke-width="18"/>`)
  } else {
    for (const sev of ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const) {
      const val = counts[sev]
      if (val <= 0) continue
      const len = (val / total) * circ
      segments.push(
        `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${colors[sev]}" stroke-width="18" stroke-dasharray="${len.toFixed(2)} ${(circ - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>`,
      )
      offset += len
    }
  }

  return `<svg width="150" height="150" viewBox="0 0 150 150" role="img" aria-label="Severity distribution">
    ${segments.join("\n")}
    <text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="currentColor" font-size="24" font-weight="700">${total}</text>
    <text x="${cx}" y="${cy + 15}" text-anchor="middle" fill="#A1A1AA" font-size="11">FINDINGS</text>
  </svg>`
}

function buildCategoryBarSvg(findings: readonly { readonly category: string }[]): string {
  const map = new Map<string, number>()
  for (const f of findings) {
    const cat = f.category || "general"
    map.set(cat, (map.get(cat) ?? 0) + 1)
  }
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
  if (entries.length === 0) {
    return `<svg width="320" height="120" viewBox="0 0 320 120"><text x="160" y="64" text-anchor="middle" fill="#A1A1AA" font-size="12">No category data</text></svg>`
  }
  const maxVal = Math.max(1, ...entries.map((e) => e[1]))
  const rows = entries.map(([cat, count], idx) => {
    const y = 16 + idx * 24
    const barW = Math.max(8, Math.round((count / maxVal) * 180))
    return `<g>
      <text x="0" y="${y + 11}" fill="currentColor" font-size="11">${escapeHtml(cat.slice(0, 14))}</text>
      <rect x="96" y="${y}" width="${barW}" height="14" rx="3" fill="#E11D48"/>
      <text x="${102 + barW}" y="${y + 11}" fill="#A1A1AA" font-size="11">${count}</text>
    </g>`
  })
  const height = Math.max(80, 24 + entries.length * 24)
  return `<svg width="320" height="${height}" viewBox="0 0 320 ${height}" role="img" aria-label="Findings by category">${rows.join("")}</svg>`
}

export function generateHtmlSecurityReport(
  workspaceRoot = process.cwd(),
  options?: HtmlReportOptions,
): HtmlReportResult {
  const root = path.resolve(workspaceRoot)
  const redact = Boolean(options?.redactSecrets)
  const theme: HtmlReportTheme = options?.theme === "light" ? "light" : "dark"
  const title = options?.title?.trim() || `MitsuCode Security Audit — ${path.basename(root)}`
  const client = options?.client?.trim() || path.basename(root)
  const generatedAt = new Date().toISOString()

  const rawFindings = options?.findings ? [...options.findings] : loadFindings(root)
  const auditState = options?.auditState ?? loadAuditState(undefined)

  // Merge Engagement State vulns + findings-store with deduplication
  const seen = new Set<string>()
  const normalized: Array<{
    readonly id: string
    readonly ruleId: string
    readonly severity: FindingSeverity
    readonly status: string
    readonly source: string
    readonly category: string
    readonly title: string
    readonly file: string
    readonly line: number
    readonly description: string
    readonly evidence: string
    readonly recommendation: string
  }> = []

  for (const f of rawFindings) {
    if (seen.has(f.id)) continue
    seen.add(f.id)
    normalized.push({
      id: f.id,
      ruleId: f.ruleId,
      severity: f.severity,
      status: f.status,
      source: formatFindingSourceTag(f.source),
      category: f.category || "security",
      title: maybeRedact(f.title, redact),
      file: f.file,
      line: f.lineStart,
      description: maybeRedact(f.description || f.title, redact),
      evidence: maybeRedact(f.snippet || "", redact),
      recommendation: maybeRedact(f.recommendation || "Review and remediate according to least-privilege best practices.", redact),
    })
  }

  for (const v of auditState.vulns) {
    if (seen.has(v.id)) continue
    seen.add(v.id)
    normalized.push({
      id: v.id,
      ruleId: "ENGAGEMENT_VULN",
      severity: v.severity,
      status: v.status.toUpperCase(),
      source: "[ENGAGEMENT]",
      category: "engagement",
      title: maybeRedact(v.title, redact),
      file: v.host,
      line: 1,
      description: maybeRedact(v.title, redact),
      evidence: maybeRedact(v.repro ?? v.evidence ?? "", redact),
      recommendation: "Verify fix and re-test against authorized target.",
    })
  }

  const counts: Record<FindingSeverity, number> = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }
  for (const item of normalized) counts[item.severity]++

  const openForRisk: Finding[] = normalized
    .filter((i) => i.status !== "FIXED" && i.status !== "IGNORED" && i.status !== "RESOLVED")
    .map((i) => ({
      id: i.id,
      ruleId: i.ruleId,
      category: i.category,
      severity: i.severity,
      title: i.title,
      description: i.description,
      recommendation: i.recommendation,
      file: i.file,
      lineStart: i.line,
      lineEnd: i.line,
      snippet: i.evidence,
      source: "static",
      status: "OPEN",
      createdAt: generatedAt,
      updatedAt: generatedAt,
    }))
  const risk = calculateRiskScore(openForRisk)
  const donutSvg = buildDonutSvg(counts)
  const barSvg = buildCategoryBarSvg(normalized)

  const hostsHtml = auditState.hosts.length === 0
    ? `<p class="muted">No hosts recorded in active Engagement State.</p>`
    : `<table><thead><tr><th>Host</th><th>IP</th><th>OS</th><th>Services / Ports</th></tr></thead><tbody>${auditState.hosts
        .map(
          (h) =>
            `<tr><td>${escapeHtml(h.host)}</td><td>${escapeHtml(h.ip ?? "-")}</td><td>${escapeHtml(h.os ?? "-")}</td><td>${escapeHtml(
              h.ports.map((p) => `${p.port}/${p.protocol}${p.service ? ` (${p.service})` : ""}`).join(", ") || "-",
            )}</td></tr>`,
        )
        .join("")}</tbody></table>`

  const uniqueSources = [...new Set(normalized.map((f) => f.source))].sort()
  const sourceOptionsHtml = uniqueSources.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join("")

  const cardsHtml = normalized
    .map(
      (f, idx) => `<details class="card sev-${f.severity.toLowerCase()}" data-sev="${escapeHtml(f.severity)}" data-src="${escapeHtml(f.source)}" data-status="${escapeHtml(f.status)}" data-search="${escapeHtml(`${f.title} ${f.file} ${f.ruleId} ${f.category} ${f.description}`.toLowerCase())}">
        <summary>
          <span class="badge badge-${f.severity.toLowerCase()}">${escapeHtml(f.severity)}</span>
          <span class="tag">${escapeHtml(f.source)}</span>
          <strong>${escapeHtml(f.title)}</strong>
          <span class="loc">${escapeHtml(f.file)}:${f.line}</span>
        </summary>
        <div class="card-body">
          <div class="meta">Rule: <code>${escapeHtml(f.ruleId)}</code> · Status: <code>${escapeHtml(f.status)}</code> · Category: <code>${escapeHtml(f.category)}</code></div>
          <h4>Description</h4>
          <p>${escapeHtml(f.description)}</p>
          <h4>Evidence / PoC</h4>
          <div class="code-wrap">
            <pre id="poc-${idx}"><code>${escapeHtml(f.evidence || "(no snippet)")}</code></pre>
            <button type="button" class="copy-btn" data-copy="poc-${idx}">Copy</button>
          </div>
          <h4>Remediation</h4>
          <p>${escapeHtml(f.recommendation)}</p>
        </div>
      </details>`,
    )
    .join("\n")

  const html = `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
:root{--bg:#0B0B0F;--card:#14141B;--border:#272732;--fg:#F4F4F5;--muted:#A1A1AA;--accent:#E11D48;--code:#09090D;}
[data-theme="light"]{--bg:#F8FAFC;--card:#FFFFFF;--border:#E2E8F0;--fg:#0F172A;--muted:#475569;--accent:#BE123C;--code:#F1F5F9;}
*{box-sizing:border-box;} body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg);line-height:1.5;}
.wrap{max-width:1100px;margin:0 auto;padding:28px 20px 60px;}
header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:1px solid var(--border);padding-bottom:18px;margin-bottom:24px;}
h1{margin:0 0 6px;font-size:24px;} .muted{color:var(--muted);font-size:13px;}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px;margin-bottom:24px;}
.panel{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:16px;}
.score{font-size:38px;font-weight:800;color:var(--accent);line-height:1;}
.controls{display:flex;flex-wrap:wrap;gap:10px;margin-bottom:18px;}
input,select,button{background:var(--card);color:var(--fg);border:1px solid var(--border);border-radius:6px;padding:8px 10px;font-size:13px;}
button{cursor:pointer;} button:hover{border-color:var(--accent);}
.card{background:var(--card);border:1px solid var(--border);border-left:4px solid var(--border);border-radius:8px;margin-bottom:10px;padding:10px 14px;}
.sev-critical{border-left-color:#E11D48;} .sev-high{border-left-color:#F97316;} .sev-medium{border-left-color:#EAB308;} .sev-low{border-left-color:#38BDF8;}
summary{cursor:pointer;display:flex;flex-wrap:wrap;align-items:center;gap:8px;}
.badge{font-size:11px;font-weight:700;padding:2px 7px;border-radius:4px;color:#fff;}
.badge-critical{background:#E11D48;} .badge-high{background:#EA580C;} .badge-medium{background:#CA8A04;} .badge-low{background:#0284C7;}
.tag{font-size:11px;color:var(--muted);border:1px solid var(--border);padding:1px 6px;border-radius:4px;}
.loc{margin-left:auto;font-family:ui-monospace,monospace;font-size:12px;color:var(--muted);}
.card-body{margin-top:12px;padding-top:10px;border-top:1px solid var(--border);}
.code-wrap{position:relative;} pre{background:var(--code);border:1px solid var(--border);border-radius:6px;padding:12px;overflow-x:auto;font-size:12px;}
.copy-btn{position:absolute;top:8px;right:8px;padding:4px 8px;font-size:11px;}
table{width:100%;border-collapse:collapse;font-size:13px;} th,td{text-align:left;padding:8px;border-bottom:1px solid var(--border);}
@media print{body{background:#fff;color:#000;}.controls,.copy-btn,#theme-toggle{display:none!important;}.card{break-inside:avoid;}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>${escapeHtml(title)}</h1>
      <div class="muted">Client: ${escapeHtml(client)} · Generated by MitsuCode v1.0.0 · ${escapeHtml(generatedAt)}${redact ? " · Secrets Redacted" : ""}</div>
    </div>
    <button type="button" id="theme-toggle">Toggle Light/Dark</button>
  </header>

  <section class="grid">
    <div class="panel">
      <div class="muted">Executive Risk Score</div>
      <div class="score">${risk.score} / 100</div>
      <div class="muted">Rating: <strong>${escapeHtml(risk.rating)}</strong></div>
      <div class="muted" style="margin-top:8px;">CRIT: ${counts.CRITICAL} · HIGH: ${counts.HIGH} · MED: ${counts.MEDIUM} · LOW: ${counts.LOW}</div>
    </div>
    <div class="panel" style="display:flex;justify-content:center;align-items:center;">${donutSvg}</div>
    <div class="panel">${barSvg}</div>
  </section>

  <section class="controls">
    <input id="q" type="search" placeholder="Search findings, files, rule IDs..." style="flex:1;min-width:220px;" />
    <select id="sev"><option value="">All Severities</option><option>CRITICAL</option><option>HIGH</option><option>MEDIUM</option><option>LOW</option></select>
    <select id="src"><option value="">All Sources</option>${sourceOptionsHtml}</select>
    <select id="status"><option value="">All Statuses</option><option>OPEN</option><option>CONFIRMED</option><option>FIXED</option><option>IGNORED</option></select>
  </section>

  <section id="findings-list">
    ${cardsHtml || `<p class="muted">No findings recorded.</p>`}
  </section>

  <section class="panel" style="margin-top:24px;">
    <h3 style="margin-top:0;">Engagement Hosts &amp; Services</h3>
    ${hostsHtml}
  </section>
</div>
<script id="report-data" type="application/json">${safeJsonForScript({ title, client, generatedAt, risk, counts, totalFindings: normalized.length })}</script>
<script>
(function(){
  var q=document.getElementById('q'), sev=document.getElementById('sev'), src=document.getElementById('src'), st=document.getElementById('status');
  function apply(){
    var term=(q.value||'').toLowerCase(), sv=sev.value, sr=src.value, ss=st.value;
    document.querySelectorAll('#findings-list .card').forEach(function(el){
      var ok=(!term||el.dataset.search.indexOf(term)!==-1)&&(!sv||el.dataset.sev===sv)&&(!sr||el.dataset.src===sr)&&(!ss||el.dataset.status===ss);
      el.style.display=ok?'':'none';
    });
  }
  q.addEventListener('input',apply); sev.addEventListener('change',apply); src.addEventListener('change',apply); st.addEventListener('change',apply);
  document.getElementById('theme-toggle').addEventListener('click',function(){
    var cur=document.documentElement.getAttribute('data-theme');
    document.documentElement.setAttribute('data-theme',cur==='light'?'dark':'light');
  });
  document.querySelectorAll('.copy-btn').forEach(function(btn){
    btn.addEventListener('click',function(){
      var pre=document.getElementById(btn.dataset.copy);
      var txt=pre?(pre.textContent||''):'';
      if(navigator.clipboard&&navigator.clipboard.writeText){
        navigator.clipboard.writeText(txt);
      } else {
        var ta=document.createElement('textarea'); ta.value=txt; ta.style.position='fixed'; ta.style.opacity='0';
        document.body.appendChild(ta); ta.select(); try{document.execCommand('copy');}catch(e){} document.body.removeChild(ta);
      }
      btn.textContent='Copied'; setTimeout(function(){btn.textContent='Copy';},1200);
    });
  });
})();
</script>
</body>
</html>`

  const outPath = options?.outputPath
    ? path.isAbsolute(options.outputPath)
      ? options.outputPath
      : path.resolve(root, options.outputPath)
    : path.join(root, "MITSUCODE_SECURITY_REPORT.html")

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, html, "utf8")

  return {
    filePath: outPath,
    html,
    riskScore: risk.score,
    totalFindings: normalized.length,
    message: `Exported offline HTML security report (${normalized.length} finding(s), Risk ${risk.score}/100) to ${outPath}`,
  }
}
