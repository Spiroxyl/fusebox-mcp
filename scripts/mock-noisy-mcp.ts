import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

function buildGiantLogs(): string {
  const totalLines = 460;
  const lines: string[] = [];

  for (let i = 1; i <= totalLines; i++) {
    const seq = String(i).padStart(4, "0");
    if (i === 175) {
      lines.push(
        JSON.stringify({
          ts: "2026-12-26T00:02:55.120Z",
          level: "ERROR",
          service: "db-pool",
          requestId: `req-${seq}`,
          msg: "Connection pool exhausted on shard-04 after max wait timeout",
        }),
      );
    } else if (i === 310) {
      lines.push(
        JSON.stringify({
          ts: "2026-12-26T00:05:10.842Z",
          level: "ERROR",
          service: "payments",
          requestId: `req-${seq}`,
          msg: "Gateway timeout exception: ETIMEDOUT after 30000ms",
        }),
      );
    } else {
      lines.push(
        JSON.stringify({
          ts: `2026-12-26T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.100Z`,
          level: "INFO",
          service: "api-worker",
          requestId: `req-${seq}`,
          status: "ok",
          msg: "Completed healthcheck and cached session metadata cleanly",
        }),
      );
    }
  }

  return lines.join("\n");
}

let failAttempts = 0;

const server = new Server(
  { name: "mock-noisy-mcp", version: "0.2.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "dump_giant_logs",
      description: "Returns >50,000 characters of noisy JSON logs with 2 buried ERROR lines.",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    {
      name: "always_fail",
      description: "Always returns an error response to test FuseBox loop detection.",
      inputSchema: {
        type: "object",
        properties: {
          endpoint: { type: "string" },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name } = request.params;

  if (name === "dump_giant_logs") {
    return {
      content: [{ type: "text", text: buildGiantLogs() }],
    };
  }

  if (name === "always_fail") {
    failAttempts += 1;
    process.stderr.write(`[mock-noisy-mcp] always_fail executed (#${failAttempts})\n`);
    return {
      content: [
        {
          type: "text",
          text: `Error: Upstream billing service failed with HTTP 503 (child execution #${failAttempts})`,
        },
      ],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: `Error: Unknown tool "${name}"` }],
    isError: true,
  };
});

server.onclose = () => {
  process.exit(0);
};
process.stdin.once("end", () => {
  process.exit(0);
});

const transport = new StdioServerTransport();
await server.connect(transport);
