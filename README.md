# FuseBox

[![CI](https://github.com/Spiroxyl/fusebox-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Spiroxyl/fusebox-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/Spiroxyl/fusebox-mcp/blob/main/LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Release v0.2.0](https://img.shields.io/badge/Release-v0.2.0-orange)](https://github.com/Spiroxyl/fusebox-mcp/releases/tag/v0.2.0)
[![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

A 1-line MCP proxy that trims noisy tool outputs by 90%+, kills runaway agent loops, caps spend, and prints per-PR cost receipts.

Zero Docker, zero cloud services, local-first SQLite via Node.js 22+ `node:sqlite`, MIT licensed.

## Try it now (no global install)

```bash
npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 -- <your-mcp-command>
```

## Why FuseBox?

- **Smart output trimming**: Any tool response over `--max-chars` (default `4000`) is saved to `os.tmpdir()/fusebox/<sessionId>/<callId>.txt`, returning a compact head / matching-error-lines / tail preview with a footer banner.
- **On-demand inspection**: Automatically injects `fusebox_read_saved_output({ filePath, startLine, endLine })` so the agent can pull exact line ranges without blowing its context window.
- **4x loop breaker**: Tracks consecutive identical failing `(toolName + argsHash)` calls and short-circuits attempts `#4`, `#5`, and beyond without executing the child server.
- **Spend cap circuit breaker**: Tracks cumulative estimated token spend (default `$3/MTok`) and blocks further tool calls once `--max-spend` is reached.
- **Local cost receipts**: Records sessions and tool calls in `~/.fusebox/fusebox.db`, hides 0-call probe sessions by default, and exports ASCII tables, Markdown PR cards (`--markdown`), or structured JSON (`--json`).
- **Cross-platform Windows support**: Automatically resolves `npx`, `npm`, `pnpm`, and `yarn` to `.cmd` wrappers on Windows so the same commands work everywhere.

## Real-World Benchmarks

| Workload | Raw Output (est.) | Trimmed Output (est.) | Savings | Notes |
| :--- | ---: | ---: | ---: | :--- |
| Playwright HN snapshot | 10,757 tokens | 422 tokens | ~96% | Compact preview + full file saved |
| `package-lock.json` read | 18,049 tokens | 548 tokens | ~97% | On-demand line-range inspection |
| 600-line error log | 20,527 tokens | 942 tokens | ~95% | Buried error line preserved |

*Token estimates use `Math.ceil(chars / 4)`.*

## 3-Line Setup

Wrap any existing stdio MCP server by placing `npx -y github:Spiroxyl/fusebox-mcp wrap --max-spend 1.00 --` in front of its command.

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

## CLI Reference

```bash
# Wrap any stdio MCP server (all FuseBox logs go to stderr; stdout stays strict JSON-RPC)
fusebox wrap [--max-spend <usd>] [--max-chars <n>] [--rate <usd>] [--session <id>] [--db <path>] -- <command> [args...]

# Print cost receipt table (hides 0-call probe sessions by default)
fusebox report [--session <id>] [--all] [--markdown] [--json] [--db <path>]

# Clear stored sessions and tool calls from SQLite
fusebox reset [--db <path>]
```

## GitHub PR Cost Receipts

Generate a copy-pasteable PR comment card with `fusebox report --markdown`:

### FuseBox AI Cost Receipt

![Status: Under Budget](https://img.shields.io/badge/FuseBox-Under%20Budget-brightgreen)

| Metric | Value |
| :--- | :--- |
| **Total Tokens** | 20,921 raw -> 1,752 sent (7 tool calls) |
| **Tokens Saved by Trimming** | 19,169 (91.6%) |
| **Estimated Cost / Saved** | $0.0053 spent / $0.0575 saved |
| **Loops & Budget Caps** | 2 loops blocked, 0 budget caps triggered |

<sub>Generated locally by FuseBox v0.2.0 (`fusebox report --markdown`)</sub>

See [examples/fusebox-receipt.yml](https://github.com/Spiroxyl/fusebox-mcp/blob/main/examples/fusebox-receipt.yml) for a minimal GitHub Actions workflow that creates or updates a sticky PR comment with this receipt.

## Verify it yourself

Zero external test runners or Docker required — tests use Node's built-in `node:test` and `node:assert/strict`:

```bash
npm run build
npm test
npm run demo
npm run benchmark
```

## Local Development & Demo

Requires Node.js 22+.

```bash
git clone https://github.com/Spiroxyl/fusebox-mcp.git
cd fusebox-mcp
npm install
npm run build
npm run demo
```

`npm run demo` runs an isolated end-to-end test against a temporary SQLite database in `os.tmpdir()` (leaving `~/.fusebox/fusebox.db` untouched) covering output trimming, buried error preservation, `fusebox_read_saved_output`, the incrementing `#4`/`#5` loop breaker, spend-cap blocking, 0-call probe filtering (`--all`), ASCII/Markdown/JSON reports, Windows `.cmd` resolution, and `fusebox reset`.

Report bugs or request features in [GitHub Issues](https://github.com/Spiroxyl/fusebox-mcp/issues), or browse [Releases](https://github.com/Spiroxyl/fusebox-mcp/releases).

## License

[MIT](https://github.com/Spiroxyl/fusebox-mcp/blob/main/LICENSE)
