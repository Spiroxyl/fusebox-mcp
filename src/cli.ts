#!/usr/bin/env node
import { DEFAULT_COST_PER_MTOK_USD } from "./guard.js";
import { startProxy } from "./proxy.js";
import { FuseBoxStore, type ReportSummary, type SessionOverview } from "./store.js";
import { DEFAULT_MAX_CHARS } from "./trimmer.js";

const VERSION = "0.2.0";

function printHelp(): void {
  process.stdout.write(`FuseBox v${VERSION} — Local-first MCP stdio proxy

Usage:
  fusebox wrap [options] -- <command> [args...]
  fusebox report [--session <id>] [--all] [--markdown] [--json] [--db <path>]
  fusebox reset [--db <path>]

Wrap options:
  --max-spend <usd>      Block further tool calls once estimated spend reaches cap
  --max-chars <n>        Trim text outputs longer than n chars (default: ${DEFAULT_MAX_CHARS})
  --rate <usd>           Estimated USD per 1M tokens (alias: --cost-per-mtok, default: ${DEFAULT_COST_PER_MTOK_USD})
  --session <id>         Explicit session ID (default: auto-generated)
  --db <path>            Path to SQLite DB (default: ~/.fusebox/fusebox.db)

Report options:
  --session <id>         Show metrics for one session ID
  --all                  Include empty 0-call probe sessions in totals and session list
  --markdown             Output a GitHub PR comment receipt in Markdown
  --json                 Output structured JSON report
  --db <path>            Path to SQLite DB (default: ~/.fusebox/fusebox.db)

Reset options:
  --db <path>            Path to SQLite DB (default: ~/.fusebox/fusebox.db)

General options:
  -h, --help             Show this help message
  -v, --version          Show version
`);
}

function readFlagValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const token = args[index];
  const eqPos = token.indexOf("=");
  if (eqPos !== -1) {
    const value = token.slice(eqPos + 1);
    if (!value) {
      throw new Error(`Missing value for flag ${flag}`);
    }
    return { value, nextIndex: index };
  }
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error(`Missing value for flag ${flag}`);
  }
  return { value, nextIndex: index + 1 };
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function formatTable(rows: Array<[string, string]>): string {
  const labelWidth = Math.max(...rows.map(([label]) => label.length), 12);
  const valueWidth = Math.max(...rows.map(([, value]) => value.length), 10);
  const border = `+${"-".repeat(labelWidth + 2)}+${"-".repeat(valueWidth + 2)}+`;
  const lines = [border];
  for (const [label, value] of rows) {
    lines.push(`| ${label.padEnd(labelWidth)} | ${value.padStart(valueWidth)} |`);
  }
  lines.push(border);
  return lines.join("\n");
}

function formatReport(
  summary: ReportSummary,
  recentSessions: SessionOverview[],
  includeAll: boolean,
): string {
  const savedPct =
    summary.rawTokens > 0
      ? ((summary.savedTokens / summary.rawTokens) * 100).toFixed(1)
      : "0.0";

  const title = summary.sessionId
    ? `FuseBox Session Report (${summary.sessionId})`
    : `FuseBox Report (${summary.sessionCount} session${summary.sessionCount === 1 ? "" : "s"})`;

  const rows: Array<[string, string]> = [
    ["Total Tool Calls", formatNumber(summary.totalCalls)],
    ["Raw Tokens (est.)", formatNumber(summary.rawTokens)],
    ["Trimmed Tokens (est.)", formatNumber(summary.trimmedTokens)],
    ["Tokens Saved", `${formatNumber(summary.savedTokens)} (${savedPct}%)`],
    ["Estimated USD Saved", `$${summary.estimatedUsdSaved.toFixed(4)}`],
    ["Estimated Spend (USD)", `$${summary.estimatedSpendUsd.toFixed(4)}`],
    ["Loops Blocked", formatNumber(summary.loopsBlocked)],
    ["Budget Caps Triggered", formatNumber(summary.budgetBlocked)],
  ];

  const parts = [title, formatTable(rows)];

  if (!summary.sessionId && recentSessions.length > 0) {
    parts.push("", "Recent sessions:");
    const idWidth = Math.max("Session ID".length, ...recentSessions.map((s) => s.sessionId.length));
    const callWidth = Math.max("Calls".length, ...recentSessions.map((s) => String(s.totalCalls).length));
    const savedWidth = Math.max("Saved Tok".length, ...recentSessions.map((s) => formatNumber(s.savedTokens).length));
    const header =
      `  ${"Session ID".padEnd(idWidth)}  ${"Calls".padStart(callWidth)}  ${"Saved Tok".padStart(savedWidth)}  Command`;
    parts.push(header);
    parts.push(`  ${"-".repeat(header.length - 2)}`);
    for (const s of recentSessions) {
      parts.push(
        `  ${s.sessionId.padEnd(idWidth)}  ${String(s.totalCalls).padStart(callWidth)}  ${formatNumber(s.savedTokens).padStart(savedWidth)}  ${s.command}`,
      );
    }
  }

  if (!summary.sessionId && !includeAll && summary.hiddenEmptySessions > 0) {
    const noun = summary.hiddenEmptySessions === 1 ? "session" : "sessions";
    parts.push(
      "",
      `(${summary.hiddenEmptySessions} empty 0-call probe ${noun} hidden; pass --all to include)`,
    );
  }

  return `${parts.join("\n")}\n`;
}

function formatMarkdownReport(summary: ReportSummary): string {
  const savedPct =
    summary.rawTokens > 0
      ? ((summary.savedTokens / summary.rawTokens) * 100).toFixed(1)
      : "0.0";
  const badge =
    summary.budgetBlocked > 0
      ? "![Status: Cap Triggered](https://img.shields.io/badge/FuseBox-Cap%20Triggered-red)"
      : "![Status: Under Budget](https://img.shields.io/badge/FuseBox-Under%20Budget-brightgreen)";
  const callLabel = summary.totalCalls === 1 ? "tool call" : "tool calls";
  const loopLabel = summary.loopsBlocked === 1 ? "loop" : "loops";
  const capLabel = summary.budgetBlocked === 1 ? "budget cap" : "budget caps";

  const lines = [
    "### FuseBox AI Cost Receipt",
    "",
    badge,
    "",
    "| Metric | Value |",
    "| :--- | :--- |",
    `| **Total Tokens** | ${formatNumber(summary.rawTokens)} raw -> ${formatNumber(summary.trimmedTokens)} sent (${formatNumber(summary.totalCalls)} ${callLabel}) |`,
    `| **Tokens Saved by Trimming** | ${formatNumber(summary.savedTokens)} (${savedPct}%) |`,
    `| **Estimated Cost / Saved** | $${summary.estimatedSpendUsd.toFixed(4)} spent / $${summary.estimatedUsdSaved.toFixed(4)} saved |`,
    `| **Loops & Budget Caps** | ${formatNumber(summary.loopsBlocked)} ${loopLabel} blocked, ${formatNumber(summary.budgetBlocked)} ${capLabel} triggered |`,
    "",
    `<sub>Generated locally by FuseBox v${VERSION} (\`fusebox report --markdown\`)</sub>`,
  ];

  return `${lines.join("\n")}\n`;
}

function formatJsonReport(summary: ReportSummary, recentSessions: SessionOverview[]): string {
  const savedPercent =
    summary.rawTokens > 0
      ? Number(((summary.savedTokens / summary.rawTokens) * 100).toFixed(1))
      : 0;
  const scope = summary.sessionId ? "session" : "all";
  const payload: Record<string, unknown> = {
    version: VERSION,
    scope,
    sessionId: summary.sessionId,
    sessionCount: summary.sessionCount,
    hiddenEmptySessions: summary.hiddenEmptySessions,
    totalCalls: summary.totalCalls,
    rawTokens: summary.rawTokens,
    trimmedTokens: summary.trimmedTokens,
    savedTokens: summary.savedTokens,
    savedPercent,
    estimatedSpendUsd: summary.estimatedSpendUsd,
    estimatedUsdSaved: summary.estimatedUsdSaved,
    loopsBlocked: summary.loopsBlocked,
    budgetBlocked: summary.budgetBlocked,
    totalBlocked: summary.totalBlocked,
    status: summary.budgetBlocked > 0 ? "cap_triggered" : "under_budget",
  };
  if (scope === "all") {
    payload.recentSessions = recentSessions;
  }
  return `${JSON.stringify(payload, null, 2)}\n`;
}

async function runWrap(args: string[]): Promise<void> {
  const separatorIndex = args.indexOf("--");
  if (separatorIndex === -1 || separatorIndex === args.length - 1) {
    throw new Error(
      "Missing target MCP command. Usage: fusebox wrap [options] -- <command> [args...]",
    );
  }

  const flagArgs = args.slice(0, separatorIndex);
  const childArgs = args.slice(separatorIndex + 1);
  const command = childArgs[0];
  const commandArgs = childArgs.slice(1);

  let maxSpendUsd: number | undefined;
  let maxChars = DEFAULT_MAX_CHARS;
  let costPerMtokUsd = DEFAULT_COST_PER_MTOK_USD;
  let sessionId: string | undefined;
  let dbPath: string | undefined;

  for (let i = 0; i < flagArgs.length; i++) {
    const token = flagArgs[i];
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

    if (flag === "--max-spend") {
      const { value, nextIndex } = readFlagValue(flagArgs, i, flag);
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error(`Invalid --max-spend value "${value}": must be a number >= 0`);
      }
      maxSpendUsd = parsed;
      i = nextIndex;
    } else if (flag === "--max-chars") {
      const { value, nextIndex } = readFlagValue(flagArgs, i, flag);
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --max-chars value "${value}": must be a positive integer`);
      }
      maxChars = parsed;
      i = nextIndex;
    } else if (flag === "--rate" || flag === "--cost-per-mtok") {
      const { value, nextIndex } = readFlagValue(flagArgs, i, flag);
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid ${flag} value "${value}": must be a positive number`);
      }
      costPerMtokUsd = parsed;
      i = nextIndex;
    } else if (flag === "--session") {
      const { value, nextIndex } = readFlagValue(flagArgs, i, flag);
      sessionId = value;
      i = nextIndex;
    } else if (flag === "--db") {
      const { value, nextIndex } = readFlagValue(flagArgs, i, flag);
      dbPath = value;
      i = nextIndex;
    } else {
      throw new Error(`Unknown wrap option: ${token}`);
    }
  }

  await startProxy({
    command,
    args: commandArgs,
    maxSpendUsd,
    maxChars,
    costPerMtokUsd,
    sessionId,
    dbPath,
  });
}

function runReport(args: string[]): void {
  let sessionId: string | undefined;
  let dbPath: string | undefined;
  let includeAll = false;
  let markdown = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

    if (flag === "--session") {
      const { value, nextIndex } = readFlagValue(args, i, flag);
      sessionId = value;
      i = nextIndex;
    } else if (flag === "--db") {
      const { value, nextIndex } = readFlagValue(args, i, flag);
      dbPath = value;
      i = nextIndex;
    } else if (token === "--all") {
      includeAll = true;
    } else if (token === "--markdown") {
      markdown = true;
    } else if (token === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown report option: ${token}`);
    }
  }

  if (markdown && json) {
    throw new Error("Cannot combine --markdown and --json on fusebox report.");
  }

  const store = new FuseBoxStore(dbPath);
  try {
    const summary = store.getReport(sessionId, { includeEmpty: includeAll });
    if (!summary) {
      process.stderr.write(`[FuseBox] Session not found: ${sessionId}\n`);
      process.exitCode = 1;
      return;
    }
    const recent = sessionId
      ? []
      : store.listRecentSessions(5, { includeEmpty: includeAll });

    if (markdown) {
      process.stdout.write(formatMarkdownReport(summary));
    } else if (json) {
      process.stdout.write(formatJsonReport(summary, recent));
    } else {
      process.stdout.write(formatReport(summary, recent, includeAll));
    }
  } finally {
    store.close();
  }
}

function runReset(args: string[]): void {
  let dbPath: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;

    if (flag === "--db") {
      const { value, nextIndex } = readFlagValue(args, i, flag);
      dbPath = value;
      i = nextIndex;
    } else {
      throw new Error(`Unknown reset option: ${token}`);
    }
  }

  const store = new FuseBoxStore(dbPath);
  try {
    const { sessionsDeleted, toolCallsDeleted } = store.reset();
    process.stdout.write(
      `FuseBox store reset (${store.dbPath}): removed ${sessionsDeleted} session(s) and ${toolCallsDeleted} tool call(s).\n`,
    );
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];

  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    printHelp();
    return;
  }

  if (subcommand === "--version" || subcommand === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (subcommand === "wrap") {
    await runWrap(argv.slice(1));
    return;
  }

  if (subcommand === "report") {
    runReport(argv.slice(1));
    return;
  }

  if (subcommand === "reset") {
    runReset(argv.slice(1));
    return;
  }

  throw new Error(`Unknown command "${subcommand}". Run "fusebox --help" for usage.`);
}

main().catch((err) => {
  process.stderr.write(`[FuseBox] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
