<div align="center">

<img src="assets/banner.jpg" alt="FuseBox — Local-First MCP Proxy" width="100%" />

<h1>FuseBox</h1>

<p><strong>A 1-line MCP proxy that trims noisy tool outputs by 95%+, kills 4x retry loops, caps spend, and prints per-PR AI cost receipts.</strong></p>

<p>Zero Docker &middot; Zero Cloud &middot; Local-First SQLite (Node 22+ <code>node:sqlite</code>) &middot; MIT Licensed</p>

<p>
  <a href="https://github.com/Spiroxyl/fusebox-mcp/actions/workflows/ci.yml"><img src="https://github.com/Spiroxyl/fusebox-mcp/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/Spiroxyl/fusebox-mcp/releases/tag/v0.2.0"><img src="https://img.shields.io/badge/Release-v0.2.0-f59e0b?style=flat-square&amp;labelColor=111827" alt="Release v0.2.0" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-10b981?style=flat-square&amp;labelColor=111827&amp;logo=node.js&amp;logoColor=white" alt="Node.js 22+" /></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-ESM-3b82f6?style=flat-square&amp;labelColor=111827&amp;logo=typescript&amp;logoColor=white" alt="TypeScript ESM" /></a>
  <a href="https://github.com/Spiroxyl/fusebox-mcp/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-6366f1?style=flat-square&amp;labelColor=111827" alt="MIT License" /></a>
</p>

<p>
  <a href="#try-it-now">Quick Start</a> &middot;
  <a href="#how-it-works">How It Works</a> &middot;
  <a href="#benchmarks">Benchmarks</a> &middot;
  <a href="#client-setup">Client Setup</a> &middot;
  <a href="#pr-receipts">PR Receipts</a> &middot;
  <a href="#cli-reference">CLI &amp; Verification</a>
</p>

</div>

---

## Try It Now

Wrap any stdio MCP server in one line — no global install, no config files, no Docker:

```bash
npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 -- <your-mcp-command>
```

---

## Built for Production Agent Loops

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Smart Output Trimmer</h3>
      <p>Oversized responses (&gt; <code>--max-chars 4000</code>) are saved verbatim to temp storage while returning a compact head, buried error lines (<code>ERROR</code>, <code>TypeError</code>, <code>ECONNREFUSED</code>, <code>Traceback</code>), and tail preview.</p>
      <p>Automatically injects <code>fusebox_read_saved_output</code> with path-confined line-range reads so agents inspect only what they need.</p>
    </td>
    <td width="50%" valign="top">
      <h3>4x Loop Circuit Breaker</h3>
      <p>Hashes every call canonically (<code>{ a: 1, b: 2 }</code> equals <code>{ b: 2, a: 1 }</code>) and tracks consecutive failures.</p>
      <p>Lets attempts <code>#1–#3</code> execute, then short-circuits <code>#4</code>, <code>#5</code>, <code>#6</code>+ without touching the child server — resetting automatically on success or changed args.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Hard Spend Cap Guard</h3>
      <p>Tracks cumulative estimated token spend in real time at a configurable <code>--rate</code> (default <code>$3/MTok</code>).</p>
      <p>Once estimated spend reaches <code>--max-spend</code>, FuseBox blocks further tool calls with a clear stop message so runaway sessions cannot burn your API budget.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Local Cost Receipts</h3>
      <p>Persists sessions and tool calls locally in <code>~/.fusebox/fusebox.db</code> via Node 22+ <code>node:sqlite</code>.</p>
      <p>Hides 0-call probe sessions by default (<code>--all</code> to inspect), exports ASCII tables, GitHub PR Markdown cards, or JSON, and auto-resolves Windows <code>.cmd</code> wrappers.</p>
    </td>
  </tr>
</table>

---

## How It Works

```mermaid
flowchart LR
    A["Coding Agent\n(Claude Code / Codex /\nAntigravity / T3 Code)"] <-->|"stdio JSON-RPC\n(clean stdout)"| B["FuseBox Proxy\n(logs on stderr)"]
    B --> C{"Budget & 4x\nLoop Guard"}
    C -->|"Allowed"| D["Wrapped Stdio\nMCP Server"]
    C -->|"Blocked (#4+ or cap)"| A
    D -->|"Raw Output"| E["Smart Trimmer\n(head + errors + tail)"]
    E -->|"Compact Preview"| A
    E -.->|"Full Raw Output"| F["Temp Store\nfusebox_read_saved_output"]
    E -.->|"Metrics"| G["Local SQLite\n~/.fusebox/fusebox.db"]
    G -.->|"fusebox report"| H["ASCII / PR Markdown /\nJSON Cost Receipt"]
```

### Before vs. After FuseBox

| Scenario | Without FuseBox | With FuseBox |
| :--- | :--- | :--- |
| **Noisy log / snapshot / lockfile** | 10,000–20,000+ tokens dumped into context every call | ~130–940 token preview with buried errors kept; full file readable by line range |
| **Broken tool retried by agent** | Child tool hammered indefinitely until context/budget dies | Attempts `#1–#3` run; `#4+` short-circuited locally with escalating stop message |
| **Long runaway session** | No hard ceiling until provider bill arrives | Blocked cleanly the moment `--max-spend` is reached |
| **Cost visibility on PRs** | Guesswork | 1-command ASCII, JSON, or GitHub PR Markdown cost receipt |

---

## Benchmarks

<p align="center">
  <img src="assets/benchmarks.svg" alt="FuseBox Verified Token Savings" width="100%" />
</p>

### Real-World Captures

| Workload | Raw Output (est.) | Sent Output (est.) | Savings | Notes |
| :--- | ---: | ---: | ---: | :--- |
| Playwright HN snapshot | 10,757 tokens | 422 tokens | ~96% | Compact preview + full file saved |
| `package-lock.json` read | 18,049 tokens | 548 tokens | ~97% | On-demand line-range inspection |
| 600-line error log | 20,527 tokens | 942 tokens | ~95% | Buried error line preserved |

### Reproducible Suite (`npm run benchmark`)

| Workload | Raw Tokens | Sent Tokens | % Saved | Calls Blocked |
| :--- | ---: | ---: | ---: | ---: |
| 80KB minified JSON | 20,034 | 130 | 99.4% | 0 |
| 1,000-line build log (buried error) | 19,509 | 890 | 95.4% | 0 |
| 10x failing retry loop | 45 | 45 | 0.0% | 7 |
| Playwright-style 900-line a11y tree | 19,706 | 919 | 95.3% | 0 |
| **Total** | **59,294** | **1,984** | **96.7%** | **7** |

<sub>Token estimates use <code>Math.ceil(chars / 4)</code>.</sub>

---

## Client Setup

Wrap any existing stdio MCP server in 3 lines by placing `npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 --` before its command.

### T3 Code

```json
{
  "command": "npx",
  "args": ["-y", "github:Spiroxyl/fusebox-mcp", "wrap", "--max-spend", "1.00", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "."]
}
```

### Antigravity (`agy mcp add`)

```bash
agy mcp add fusebox-fs -- \
  npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 -- \
  npx -y @modelcontextprotocol/server-filesystem .
```

### Claude Code (`claude mcp add`)

```bash
claude mcp add fusebox-fs -- \
  npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 -- \
  npx -y @modelcontextprotocol/server-filesystem .
```

### Codex (`codex mcp add`)

```bash
codex mcp add fusebox-fs -- \
  npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 -- \
  npx -y @modelcontextprotocol/server-filesystem .
```

---

## PR Receipts

Run `fusebox report --markdown` to generate a copy-pasteable PR comment card:

> ### FuseBox AI Cost Receipt
>
> ![Status: Under Budget](https://img.shields.io/badge/FuseBox-Under%20Budget-brightgreen)
>
> | Metric | Value |
> | :--- | :--- |
> | **Total Tokens** | 20,921 raw -> 1,752 sent (7 tool calls) |
> | **Tokens Saved by Trimming** | 19,169 (91.6%) |
> | **Estimated Cost / Saved** | $0.0053 spent / $0.0575 saved |
> | **Loops & Budget Caps** | 2 loops blocked, 0 budget caps triggered |
>
> <sub>Generated locally by FuseBox v0.2.0 (`fusebox report --markdown`)</sub>

Drop [examples/fusebox-receipt.yml](https://github.com/Spiroxyl/fusebox-mcp/blob/main/examples/fusebox-receipt.yml) into `.github/workflows/` to post and update this receipt automatically on every pull request.

---

## CLI Reference

```bash
# Wrap any stdio MCP server (FuseBox logs go to stderr; stdout stays strict JSON-RPC)
fusebox wrap [--max-spend <usd>] [--max-chars <n>] [--rate <usd>] [--session <id>] [--db <path>] -- <command> [args...]

# Print cost receipt (hides 0-call probe sessions by default)
fusebox report [--session <id>] [--all] [--markdown] [--json] [--db <path>]

# Clear stored sessions and tool calls from SQLite
fusebox reset [--db <path>]
```

## Verify It Yourself

Requires Node.js 22+. Zero external test runners or Docker required — tests run on Node's built-in `node:test` and `node:assert/strict`:

```bash
git clone https://github.com/Spiroxyl/fusebox-mcp.git
cd fusebox-mcp
npm install
npm run build
npm test
npm run demo
npm run benchmark
```

---

<div align="center">
  <p>
    <a href="https://github.com/Spiroxyl/fusebox-mcp/blob/main/LICENSE">MIT License</a> &middot;
    <a href="https://github.com/Spiroxyl/fusebox-mcp/issues">Issues</a> &middot;
    <a href="https://github.com/Spiroxyl/fusebox-mcp/releases">Releases</a>
  </p>
</div>
