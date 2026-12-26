import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveCommandForPlatform } from "../src/proxy.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const MOCK_SERVER_PATH = path.join(REPO_ROOT, "scripts", "mock-noisy-mcp.ts");

function extractText(result: { content?: unknown }): string {
  const content = Array.isArray(result.content) ? result.content : [];
  return content
    .filter((item): item is { type: "text"; text: string } => {
      return (
        typeof item === "object" &&
        item !== null &&
        (item as { type?: string }).type === "text" &&
        typeof (item as { text?: unknown }).text === "string"
      );
    })
    .map((item) => item.text)
    .join("\n");
}

function buildDefinedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

async function createWrappedClient(
  sessionId: string,
  dbPath: string,
  maxSpendUsd?: number,
): Promise<Client> {
  const wrapArgs = [
    "--import",
    "tsx",
    CLI_PATH,
    "wrap",
    "--session",
    sessionId,
    "--db",
    dbPath,
    "--max-chars",
    "4000",
  ];
  if (maxSpendUsd !== undefined) {
    wrapArgs.push("--max-spend", String(maxSpendUsd));
  }
  wrapArgs.push("--", process.execPath, "--import", "tsx", MOCK_SERVER_PATH);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: wrapArgs,
    cwd: REPO_ROOT,
    env: buildDefinedEnv(),
    stderr: "inherit",
  });

  const client = new Client(
    { name: "fusebox-demo-client", version: "0.2.0" },
    { capabilities: {} },
  );
  await client.connect(transport);
  return client;
}

function runCli(args: string[]): string {
  return execFileSync(process.execPath, ["--import", "tsx", CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

async function main(): Promise<void> {
  // 0. Verify Windows .cmd command resolution logic.
  assert.equal(resolveCommandForPlatform("npx", "win32"), "npx.cmd");
  assert.equal(resolveCommandForPlatform("npm", "win32"), "npm.cmd");
  assert.equal(resolveCommandForPlatform("pnpm", "win32"), "pnpm.cmd");
  assert.equal(resolveCommandForPlatform("yarn", "win32"), "yarn.cmd");
  assert.equal(resolveCommandForPlatform("npx.cmd", "win32"), "npx.cmd");
  assert.equal(resolveCommandForPlatform("npx", "linux"), "npx");
  console.log("PASS: resolveCommandForPlatform handles Windows .cmd wrappers cleanly.");

  const demoTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusebox-demo-"));
  const demoDbPath = path.join(demoTempDir, "fusebox-demo.db");
  const demoSessionId = `demo-${Date.now()}`;
  const budgetSessionId = `demo-budget-${Date.now()}`;
  const probeSessionId = `demo-probe-${Date.now()}`;

  console.log(`=== FuseBox v0.2.0 E2E Demo (session: ${demoSessionId}) ===`);
  console.log(`Using isolated demo DB: ${demoDbPath}`);

  try {
    const client = await createWrappedClient(demoSessionId, demoDbPath);
    try {
      // 1. Verify tool list includes wrapped tools + injected helper.
      const toolList = await client.listTools();
      const toolNames = toolList.tools.map((t) => t.name);
      console.log("Exposed tools:", toolNames.join(", "));
      assert.ok(toolNames.includes("dump_giant_logs"), "Expected dump_giant_logs tool");
      assert.ok(toolNames.includes("always_fail"), "Expected always_fail tool");
      assert.ok(
        toolNames.includes("fusebox_read_saved_output"),
        "Expected fusebox_read_saved_output tool",
      );

      // 2. Call dump_giant_logs and verify trimming + buried error preservation.
      const giantRes = await client.callTool({ name: "dump_giant_logs", arguments: {} });
      assert.notEqual(giantRes.isError, true, "dump_giant_logs should not return isError");
      const giantText = extractText(giantRes);
      assert.ok(
        giantText.length < 10_000,
        `Expected trimmed output < 10000 chars, got ${giantText.length}`,
      );
      assert.ok(giantText.includes("shard-04"), "Expected first buried ERROR (shard-04) in preview");
      assert.ok(giantText.includes("ETIMEDOUT"), "Expected second buried ERROR (ETIMEDOUT) in preview");

      const bannerMatch = giantText.match(
        /\[FuseBox\] Trimmed (\d+) -> (\d+) est\. tokens \(saved ~(\d+)%\)\. Full output saved to (.+?)\. Use fusebox_read_saved_output to inspect specific line ranges\./,
      );
      assert.ok(bannerMatch, `Expected FuseBox footer banner in:\n${giantText}`);

      const rawTokens = Number(bannerMatch[1]);
      const trimmedTokens = Number(bannerMatch[2]);
      const savedPct = Number(bannerMatch[3]);
      const savedPath = bannerMatch[4];
      assert.ok(rawTokens >= 12_000, `Expected rawTokens >= 12000, got ${rawTokens}`);
      assert.ok(trimmedTokens < rawTokens, "Expected trimmedTokens < rawTokens");
      assert.ok(savedPct > 0, "Expected savedPct > 0");
      assert.ok(fs.existsSync(savedPath), `Saved output file missing: ${savedPath}`);
      const savedContent = fs.readFileSync(savedPath, "utf8");
      assert.ok(
        savedContent.length >= 50_000,
        `Expected saved file >= 50000 chars, got ${savedContent.length}`,
      );
      console.log(
        `PASS: dump_giant_logs trimmed ${rawTokens} -> ${trimmedTokens} tokens (~${savedPct}% saved), raw file = ${savedContent.length} chars.`,
      );

      // 3. Call fusebox_read_saved_output to inspect around line 175.
      const inspectRes = await client.callTool({
        name: "fusebox_read_saved_output",
        arguments: {
          filePath: savedPath,
          startLine: 170,
          endLine: 185,
        },
      });
      assert.notEqual(inspectRes.isError, true, "fusebox_read_saved_output should succeed");
      const inspectText = extractText(inspectRes);
      assert.ok(inspectText.includes("L175:"), "Expected L175: in saved output snippet");
      assert.ok(inspectText.includes("shard-04"), "Expected shard-04 in saved output snippet");
      console.log("PASS: fusebox_read_saved_output returned L175 error line accurately.");

      // 4. Trigger 4x loop breaker on always_fail and verify incrementing attempt counter (#4, #5).
      for (let attempt = 1; attempt <= 3; attempt++) {
        const failRes = await client.callTool({
          name: "always_fail",
          arguments: { endpoint: "/charge" },
        });
        const failText = extractText(failRes);
        assert.equal(
          failRes.isError,
          true,
          `always_fail attempt #${attempt} should have isError: true`,
        );
        assert.ok(
          failText.includes(`child execution #${attempt}`),
          `Expected child execution #${attempt}, got: ${failText}`,
        );
      }

      for (const blockedAttempt of [4, 5]) {
        const blockedRes = await client.callTool({
          name: "always_fail",
          arguments: { endpoint: "/charge" },
        });
        const blockedText = extractText(blockedRes);
        assert.equal(
          blockedRes.isError,
          true,
          `Attempt #${blockedAttempt} should have isError: true`,
        );
        assert.ok(
          blockedText.includes("FuseBox Loop Breaker"),
          `Expected loop breaker message on attempt #${blockedAttempt}, got: ${blockedText}`,
        );
        assert.ok(
          blockedText.includes(`(attempt #${blockedAttempt} blocked)`),
          `Expected (attempt #${blockedAttempt} blocked) in: ${blockedText}`,
        );
        assert.ok(
          !blockedText.includes(`child execution #${blockedAttempt}`),
          `Attempt #${blockedAttempt} must not execute child server`,
        );
      }
      console.log(
        "PASS: Loop breaker short-circuited attempts #4 and #5 with incrementing attempt counters.",
      );
    } finally {
      await client.close();
    }

    // 5. Spend-cap check: blocks follow-up call once estimated spend exceeds --max-spend.
    console.log(`\n=== FuseBox Spend-Cap Check (session: ${budgetSessionId}) ===`);
    const budgetClient = await createWrappedClient(budgetSessionId, demoDbPath, 0.0001);
    try {
      const first = await budgetClient.callTool({ name: "dump_giant_logs", arguments: {} });
      assert.notEqual(first.isError, true, "First call under budget check should succeed");

      const second = await budgetClient.callTool({ name: "dump_giant_logs", arguments: {} });
      const secondText = extractText(second);
      assert.equal(second.isError, true, "Second call should be blocked by spend cap");
      assert.ok(
        secondText.includes("FuseBox Budget Guard"),
        `Expected budget guard message, got: ${secondText}`,
      );
      console.log("PASS: spend cap blocked follow-up tool call after exceeding $0.0001.");
    } finally {
      await budgetClient.close();
    }

    // 6. Probe session check: 0-call session should be hidden unless --all is passed.
    const probeClient = await createWrappedClient(probeSessionId, demoDbPath);
    try {
      await probeClient.listTools();
    } finally {
      await probeClient.close();
    }

    const defaultJson = JSON.parse(runCli(["report", "--json", "--db", demoDbPath])) as {
      sessionCount: number;
      hiddenEmptySessions: number;
      totalCalls: number;
      status: string;
    };
    assert.equal(defaultJson.sessionCount, 2, "Expected 2 non-empty sessions by default");
    assert.equal(defaultJson.hiddenEmptySessions, 1, "Expected 1 hidden 0-call probe session");

    const allJson = JSON.parse(runCli(["report", "--all", "--json", "--db", demoDbPath])) as {
      sessionCount: number;
      hiddenEmptySessions: number;
    };
    assert.equal(allJson.sessionCount, 3, "Expected 3 total sessions with --all");
    assert.equal(allJson.hiddenEmptySessions, 0, "Expected 0 hidden sessions with --all");
    console.log("PASS: 0-call probe session hidden from default report and visible with --all.");

    // 7. Run fusebox report (ASCII, Markdown, JSON) and validate contents.
    console.log("\n=== FuseBox Report Output ===");
    const reportOutput = runCli(["report", "--session", demoSessionId, "--db", demoDbPath]);
    process.stdout.write(reportOutput);

    const parseMetric = (label: string): string => {
      const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = reportOutput.match(new RegExp(`\\|\\s*${escaped}\\s*\\|\\s*([^|]+?)\\s*\\|`));
      assert.ok(match, `Missing metric row "${label}" in report output`);
      return match[1].trim();
    };

    assert.equal(parseMetric("Total Tool Calls"), "7", "Expected 7 total tool calls in demo session");
    const reportRaw = Number(parseMetric("Raw Tokens (est.)").replace(/,/g, ""));
    const reportTrimmed = Number(parseMetric("Trimmed Tokens (est.)").replace(/,/g, ""));
    const reportSaved = Number(parseMetric("Tokens Saved").split(" ")[0].replace(/,/g, ""));
    assert.ok(reportRaw >= 12_000, `Expected report raw tokens >= 12000, got ${reportRaw}`);
    assert.ok(reportTrimmed < reportRaw, "Expected report trimmed tokens < raw tokens");
    assert.ok(reportSaved > 0, "Expected report saved tokens > 0");
    assert.match(parseMetric("Estimated USD Saved"), /^\$\d+\.\d{4}$/);
    assert.equal(parseMetric("Loops Blocked"), "2", "Expected 2 loops blocked in demo session");

    console.log("\n=== FuseBox Markdown Receipt Output ===");
    const markdownOutput = runCli([
      "report",
      "--session",
      demoSessionId,
      "--markdown",
      "--db",
      demoDbPath,
    ]);
    process.stdout.write(markdownOutput);
    assert.ok(markdownOutput.includes("### FuseBox AI Cost Receipt"));
    assert.ok(markdownOutput.includes("Under Budget"));
    assert.ok(markdownOutput.includes("Total Tokens"));
    assert.ok(markdownOutput.includes("Tokens Saved by Trimming"));
    assert.ok(markdownOutput.includes("Estimated Cost / Saved"));
    assert.ok(markdownOutput.includes("Loops & Budget Caps"));

    const budgetMarkdown = runCli([
      "report",
      "--session",
      budgetSessionId,
      "--markdown",
      "--db",
      demoDbPath,
    ]);
    assert.ok(budgetMarkdown.includes("Cap Triggered"), "Expected Cap Triggered badge on budget session");

    const sessionJson = JSON.parse(
      runCli(["report", "--session", demoSessionId, "--json", "--db", demoDbPath]),
    ) as { totalCalls: number; loopsBlocked: number; status: string };
    assert.equal(sessionJson.totalCalls, 7);
    assert.equal(sessionJson.loopsBlocked, 2);
    assert.equal(sessionJson.status, "under_budget");
    console.log("PASS: ASCII, Markdown, and JSON reports all validated.");

    // 8. Verify fusebox reset clears the isolated demo DB cleanly.
    const resetOutput = runCli(["reset", "--db", demoDbPath]);
    process.stdout.write(resetOutput);
    assert.ok(resetOutput.includes("3 session(s)"), `Expected 3 sessions deleted, got: ${resetOutput}`);
    assert.ok(
      resetOutput.includes("9 tool call(s)"),
      `Expected 9 tool calls deleted, got: ${resetOutput}`,
    );

    const emptyJson = JSON.parse(runCli(["report", "--all", "--json", "--db", demoDbPath])) as {
      sessionCount: number;
      totalCalls: number;
    };
    assert.equal(emptyJson.sessionCount, 0);
    assert.equal(emptyJson.totalCalls, 0);
    console.log("PASS: fusebox reset cleared all demo sessions and tool calls cleanly.");

    console.log("\nDemo completed: all end-to-end FuseBox v0.2.0 checks passed.");
  } finally {
    fs.rmSync(demoTempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    console.log(`Cleaned up isolated demo DB directory: ${demoTempDir}`);
  }
}

main().catch((err) => {
  console.error("DEMO FAILED:", err);
  process.exit(1);
});
