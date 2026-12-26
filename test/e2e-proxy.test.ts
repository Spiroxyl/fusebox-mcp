import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getFuseBoxTempRoot } from "../src/trimmer.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DIST_CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const MOCK_SERVER_PATH = path.join(REPO_ROOT, "scripts", "mock-noisy-mcp.ts");

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusebox-e2e-test-"));
const dbPath = path.join(tempDir, "e2e.db");
const sessionIdsToClean: string[] = [];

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

async function createWrappedClient(sessionId: string, maxSpendUsd?: number): Promise<Client> {
  sessionIdsToClean.push(sessionId);
  const args = [
    DIST_CLI_PATH,
    "wrap",
    "--session",
    sessionId,
    "--db",
    dbPath,
    "--max-chars",
    "4000",
  ];
  if (maxSpendUsd !== undefined) {
    args.push("--max-spend", String(maxSpendUsd));
  }
  args.push("--", process.execPath, "--import", "tsx", MOCK_SERVER_PATH);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    cwd: REPO_ROOT,
    env: buildDefinedEnv(),
    stderr: "pipe",
  });

  const client = new Client(
    { name: "fusebox-e2e-test", version: "0.2.0" },
    { capabilities: {} },
  );
  await client.connect(transport);
  return client;
}

function runDistCli(args: string[]): string {
  return execFileSync(process.execPath, [DIST_CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  for (const sessionId of sessionIdsToClean) {
    fs.rmSync(path.join(getFuseBoxTempRoot(), sessionId), {
      recursive: true,
      force: true,
    });
  }
});

describe("e2e proxy (dist/cli.js)", () => {
  it("proxies stdio MCP, trims logs, inspects saved output, blocks loops/spend, and renders reports", async () => {
    assert.ok(fs.existsSync(DIST_CLI_PATH), "Run npm run build before npm test");

    const mainSessionId = `e2e-main-${Date.now()}`;
    const budgetSessionId = `e2e-budget-${Date.now()}`;

    const client = await createWrappedClient(mainSessionId);
    try {
      const toolList = await client.listTools();
      const names = toolList.tools.map((t) => t.name);
      assert.ok(names.includes("dump_giant_logs"));
      assert.ok(names.includes("always_fail"));
      assert.ok(names.includes("fusebox_read_saved_output"));

      const giantRes = await client.callTool({ name: "dump_giant_logs", arguments: {} });
      assert.notEqual(giantRes.isError, true);
      const giantText = extractText(giantRes);
      assert.ok(giantText.length < 4000, `Expected preview < 4000 chars, got ${giantText.length}`);
      assert.ok(giantText.includes("shard-04"));
      assert.ok(giantText.includes("ETIMEDOUT"));

      const match = giantText.match(/Full output saved to (.+?)\. Use fusebox_read_saved_output/);
      assert.ok(match, "Expected saved file path in trim banner");
      const savedPath = match[1];
      assert.ok(fs.existsSync(savedPath));

      const inspectRes = await client.callTool({
        name: "fusebox_read_saved_output",
        arguments: { filePath: savedPath, startLine: 170, endLine: 185 },
      });
      assert.notEqual(inspectRes.isError, true);
      assert.ok(extractText(inspectRes).includes("L175:"));

      const traversalRes = await client.callTool({
        name: "fusebox_read_saved_output",
        arguments: { filePath: "../../etc/passwd", startLine: 1, endLine: 5 },
      });
      assert.equal(traversalRes.isError, true);
      assert.match(extractText(traversalRes), /Access denied/i);

      for (let i = 1; i <= 3; i++) {
        const failRes = await client.callTool({
          name: "always_fail",
          arguments: { endpoint: "/v1/pay" },
        });
        assert.equal(failRes.isError, true);
        assert.ok(extractText(failRes).includes(`child execution #${i}`));
      }

      for (const blockedAttempt of [4, 5]) {
        const blockedRes = await client.callTool({
          name: "always_fail",
          arguments: { endpoint: "/v1/pay" },
        });
        assert.equal(blockedRes.isError, true);
        const text = extractText(blockedRes);
        assert.ok(text.includes("FuseBox Loop Breaker"));
        assert.ok(text.includes(`(attempt #${blockedAttempt} blocked)`));
      }
    } finally {
      await client.close();
    }

    const budgetClient = await createWrappedClient(budgetSessionId, 0.0001);
    try {
      const first = await budgetClient.callTool({ name: "dump_giant_logs", arguments: {} });
      assert.notEqual(first.isError, true);
      const second = await budgetClient.callTool({ name: "dump_giant_logs", arguments: {} });
      assert.equal(second.isError, true);
      assert.ok(extractText(second).includes("FuseBox Budget Guard"));
    } finally {
      await budgetClient.close();
    }

    const jsonReport = JSON.parse(
      runDistCli(["report", "--session", mainSessionId, "--json", "--db", dbPath]),
    ) as { totalCalls: number; loopsBlocked: number; status: string };
    assert.equal(jsonReport.totalCalls, 8);
    assert.equal(jsonReport.loopsBlocked, 2);
    assert.equal(jsonReport.status, "under_budget");

    const mainMarkdown = runDistCli([
      "report",
      "--session",
      mainSessionId,
      "--markdown",
      "--db",
      dbPath,
    ]);
    assert.ok(mainMarkdown.includes("### FuseBox AI Cost Receipt"));
    assert.ok(mainMarkdown.includes("Under Budget"));

    const budgetMarkdown = runDistCli([
      "report",
      "--session",
      budgetSessionId,
      "--markdown",
      "--db",
      dbPath,
    ]);
    assert.ok(budgetMarkdown.includes("Cap Triggered"));
  });
});
