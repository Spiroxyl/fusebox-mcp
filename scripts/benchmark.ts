import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { FuseBoxStore } from "../src/store.js";
import { getFuseBoxTempRoot } from "../src/trimmer.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const DIST_CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const SRC_CLI_PATH = path.join(REPO_ROOT, "src", "cli.ts");
const SELF_PATH = path.join(REPO_ROOT, "scripts", "benchmark.ts");

function buildMinifiedJson80k(): string {
  const items: Array<Record<string, unknown>> = [];
  let i = 0;
  let approxLen = 20;
  while (approxLen < 80_000) {
    i += 1;
    const item = {
      id: i,
      sku: `SKU-${String(i).padStart(5, "0")}`,
      name: `Catalog Item ${i} Synthetic Record`,
      region: i % 2 === 0 ? "us-east-1" : "eu-west-1",
      priceCents: 199 + (i % 900),
      tags: ["alpha", "beta", "inventory", "active"],
    };
    items.push(item);
    approxLen += JSON.stringify(item).length + 1;
  }
  return JSON.stringify({ generatedAt: "2026-12-26T00:00:00Z", count: items.length, items });
}

function build1000LineBuildLog(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 1000; i++) {
    if (i === 520) {
      lines.push(
        `[520/1000] ERROR src/payments/invoice.ts(88,14): TypeError: Cannot read properties of null (reading 'totalCents')`,
      );
    } else {
      lines.push(
        `[${String(i).padStart(4, "0")}/1000] vite:transform transformed module src/features/mod_${String(i).padStart(4, "0")}.ts in ${(i % 9) + 1}ms`,
      );
    }
  }
  return lines.join("\n");
}

function build900LineA11yTree(): string {
  const lines = ["- document [ref=e1]: \"Engineering News\""];
  for (let i = 2; i <= 900; i++) {
    if (i % 15 === 0) {
      lines.push(`  - heading "Story Group ${Math.floor(i / 15)}" [level=3] [ref=e${i}]`);
    } else if (i % 3 === 0) {
      lines.push(
        `    - link "Release Notes Article #${i} discussing distributed systems performance" [ref=e${i}] [cursor=pointer]:`,
      );
    } else {
      lines.push(`    - generic [ref=e${i}]: "metadata item ${i} | 128 points | 42 comments | 3h ago"`);
    }
  }
  return lines.join("\n");
}

async function runMockServer(): Promise<void> {
  let deployAttempts = 0;

  const server = new Server(
    { name: "fusebox-bench-mock", version: "0.2.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: "bench_minified_json",
        description: "Returns ~80KB single-line minified JSON catalog.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "bench_build_log",
        description: "Returns 1,000-line build log with a buried error at line 520.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "bench_retry_loop",
        description: "Always fails to simulate a runaway retry loop.",
        inputSchema: { type: "object", properties: { target: { type: "string" } } },
      },
      {
        name: "bench_a11y_tree",
        description: "Returns a Playwright-style 900-line accessibility tree snapshot.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name } = request.params;
    if (name === "bench_minified_json") {
      return { content: [{ type: "text", text: buildMinifiedJson80k() }] };
    }
    if (name === "bench_build_log") {
      return { content: [{ type: "text", text: build1000LineBuildLog() }] };
    }
    if (name === "bench_retry_loop") {
      deployAttempts += 1;
      return {
        content: [
          {
            type: "text",
            text: `Error: Deployment check failed with HTTP 502 (attempt #${deployAttempts})`,
          },
        ],
        isError: true,
      };
    }
    if (name === "bench_a11y_tree") {
      return { content: [{ type: "text", text: build900LineA11yTree() }] };
    }
    return {
      content: [{ type: "text", text: `Error: Unknown benchmark tool "${name}"` }],
      isError: true,
    };
  });

  server.onclose = () => process.exit(0);
  process.stdin.once("end", () => process.exit(0));
  await server.connect(new StdioServerTransport());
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

function formatPct(raw: number, saved: number): string {
  if (raw <= 0) {
    return "0.0%";
  }
  return `${((saved / raw) * 100).toFixed(1)}%`;
}

async function runBenchmark(): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusebox-bench-"));
  const dbPath = path.join(tempDir, "bench.db");
  const sessionIds: string[] = [];

  const proxyArgsPrefix = fs.existsSync(DIST_CLI_PATH)
    ? [DIST_CLI_PATH]
    : ["--import", "tsx", SRC_CLI_PATH];

  const runSession = async (
    label: string,
    sessionId: string,
    fn: (client: Client) => Promise<void>,
  ) => {
    sessionIds.push(sessionId);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        ...proxyArgsPrefix,
        "wrap",
        "--session",
        sessionId,
        "--db",
        dbPath,
        "--max-chars",
        "4000",
        "--",
        process.execPath,
        "--import",
        "tsx",
        SELF_PATH,
        "--mock-server",
      ],
      cwd: REPO_ROOT,
      env: buildDefinedEnv(),
      stderr: "pipe",
    });

    const client = new Client(
      { name: "fusebox-benchmark", version: "0.2.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
    try {
      await fn(client);
    } finally {
      await client.close();
    }

    const store = new FuseBoxStore(dbPath);
    try {
      const report = store.getReport(sessionId);
      assert.ok(report, `Missing report for benchmark session ${sessionId}`);
      return {
        label,
        rawTokens: report.rawTokens,
        sentTokens: report.trimmedTokens,
        savedTokens: report.savedTokens,
        callsBlocked: report.totalBlocked,
      };
    } finally {
      store.close();
    }
  };

  try {
    const ts = Date.now();
    const results = [];

    results.push(
      await runSession("80KB minified JSON", `bench-json-${ts}`, async (client) => {
        const res = await client.callTool({ name: "bench_minified_json", arguments: {} });
        assert.notEqual(res.isError, true);
      }),
    );

    results.push(
      await runSession("1,000-line build log (buried error)", `bench-log-${ts}`, async (client) => {
        const res = await client.callTool({ name: "bench_build_log", arguments: {} });
        assert.notEqual(res.isError, true);
        const text = extractText(res);
        assert.ok(text.includes("TypeError"), "Expected buried TypeError line to be preserved");
      }),
    );

    results.push(
      await runSession("10x failing retry loop", `bench-loop-${ts}`, async (client) => {
        for (let i = 1; i <= 10; i++) {
          const res = await client.callTool({
            name: "bench_retry_loop",
            arguments: { target: "prod" },
          });
          assert.equal(res.isError, true);
          if (i >= 4) {
            assert.ok(extractText(res).includes(`(attempt #${i} blocked)`));
          }
        }
      }),
    );

    results.push(
      await runSession("Playwright-style 900-line a11y tree", `bench-a11y-${ts}`, async (client) => {
        const res = await client.callTool({ name: "bench_a11y_tree", arguments: {} });
        assert.notEqual(res.isError, true);
      }),
    );

    // Assert expected invariants.
    for (const idx of [0, 1, 3]) {
      const r = results[idx];
      const pct = r.rawTokens > 0 ? (r.savedTokens / r.rawTokens) * 100 : 0;
      assert.ok(pct >= 90, `Expected >= 90% saved for "${r.label}", got ${pct.toFixed(1)}%`);
    }
    assert.equal(results[2].callsBlocked, 7, "Expected 7 calls blocked in 10x retry loop");

    const totalRaw = results.reduce((sum, r) => sum + r.rawTokens, 0);
    const totalSent = results.reduce((sum, r) => sum + r.sentTokens, 0);
    const totalSaved = results.reduce((sum, r) => sum + r.savedTokens, 0);
    const totalBlocked = results.reduce((sum, r) => sum + r.callsBlocked, 0);

    const lines = [
      "### FuseBox Reproducible Benchmark",
      "",
      "| Workload | Raw Tokens | Sent Tokens | % Saved | Calls Blocked |",
      "| :--- | ---: | ---: | ---: | ---: |",
    ];

    for (const r of results) {
      lines.push(
        `| ${r.label} | ${r.rawTokens.toLocaleString("en-US")} | ${r.sentTokens.toLocaleString("en-US")} | ${formatPct(r.rawTokens, r.savedTokens)} | ${r.callsBlocked} |`,
      );
    }

    lines.push(
      `| **Total** | ${totalRaw.toLocaleString("en-US")} | ${totalSent.toLocaleString("en-US")} | ${formatPct(totalRaw, totalSaved)} | **${totalBlocked}** |`,
    );

    process.stdout.write(`${lines.join("\n")}\n`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    for (const sessionId of sessionIds) {
      fs.rmSync(path.join(getFuseBoxTempRoot(), sessionId), {
        recursive: true,
        force: true,
      });
    }
  }
}

if (process.argv.includes("--mock-server")) {
  runMockServer().catch((err) => {
    process.stderr.write(`[bench-mock] ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
} else {
  runBenchmark().catch((err) => {
    console.error("BENCHMARK FAILED:", err);
    process.exit(1);
  });
}
