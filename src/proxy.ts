import crypto from "node:crypto";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { SessionGuard, isErrorToolResult } from "./guard.js";
import { FuseBoxStore } from "./store.js";
import { estimateTokens, readSavedOutput, trimToolResult } from "./trimmer.js";

export const READ_SAVED_OUTPUT_TOOL_NAME = "fusebox_read_saved_output";
const WINDOWS_CMD_WRAPPERS = new Set(["npx", "npm", "pnpm", "yarn"]);

export function resolveCommandForPlatform(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    return command;
  }
  const base = path.win32.basename(command).toLowerCase();
  if (WINDOWS_CMD_WRAPPERS.has(base)) {
    return `${command}.cmd`;
  }
  return command;
}

const ReadSavedOutputArgsSchema = z.object({
  filePath: z.string().min(1),
  startLine: z.coerce.number().int().min(1).optional(),
  endLine: z.coerce.number().int().min(1).optional(),
});

const READ_SAVED_OUTPUT_TOOL: Tool = {
  name: READ_SAVED_OUTPUT_TOOL_NAME,
  description:
    "Inspect a specific 1-indexed line range of an oversized tool output file saved by FuseBox.",
  inputSchema: {
    type: "object",
    properties: {
      filePath: {
        type: "string",
        description: "Absolute path reported in the FuseBox trim footer banner.",
      },
      startLine: {
        type: "number",
        description: "First line to read (1-indexed, inclusive). Defaults to 1.",
      },
      endLine: {
        type: "number",
        description: "Last line to read (1-indexed, inclusive). Defaults to startLine + 99.",
      },
    },
    required: ["filePath"],
  },
};

export interface ProxyOptions {
  command: string;
  args: string[];
  maxSpendUsd?: number;
  maxChars: number;
  costPerMtokUsd: number;
  sessionId?: string;
  dbPath?: string;
}

function logStderr(message: string): void {
  process.stderr.write(`[FuseBox] ${message}\n`);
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

export async function startProxy(options: ProxyOptions): Promise<void> {
  const sessionId =
    options.sessionId ||
    `fb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const resolvedCommand = resolveCommandForPlatform(options.command);
  const fullCommand = [resolvedCommand, ...options.args].join(" ");
  const store = new FuseBoxStore(options.dbPath);
  store.createSession({
    sessionId,
    command: fullCommand,
    maxSpendUsd: options.maxSpendUsd,
    maxChars: options.maxChars,
    costPerMtokUsd: options.costPerMtokUsd,
  });

  const guard = new SessionGuard({
    maxSpendUsd: options.maxSpendUsd,
    costPerMtokUsd: options.costPerMtokUsd,
  });

  const clientTransport = new StdioClientTransport({
    command: resolvedCommand,
    args: options.args,
    env: buildDefinedEnv(),
    stderr: "inherit",
  });

  const client = new Client(
    { name: "fusebox-proxy-client", version: "0.2.0" },
    { capabilities: {} },
  );

  try {
    await client.connect(clientTransport);
  } catch (err) {
    store.endSession(sessionId);
    store.close();
    throw new Error(
      `Failed to connect to wrapped MCP server "${fullCommand}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const server = new Server(
    { name: "fusebox", version: "0.2.0" },
    { capabilities: { tools: {} } },
  );

  let callSeq = 0;

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: Tool[] = [];
    let cursor: string | undefined;

    do {
      const response = await client.listTools(cursor ? { cursor } : undefined);
      tools.push(...response.tools);
      cursor = response.nextCursor;
    } while (cursor);

    if (!tools.some((tool) => tool.name === READ_SAVED_OUTPUT_TOOL_NAME)) {
      tools.push(READ_SAVED_OUTPUT_TOOL);
    }

    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: rawArgs } = request.params;
    const args = rawArgs ?? {};

    if (name === READ_SAVED_OUTPUT_TOOL_NAME) {
      const parsed = ReadSavedOutputArgsSchema.safeParse(args);
      if (!parsed.success) {
        const msg = `[FuseBox] Invalid arguments for ${READ_SAVED_OUTPUT_TOOL_NAME}: ${parsed.error.message}`;
        store.recordToolCall({
          sessionId,
          toolName: name,
          rawTokens: 0,
          trimmedTokens: estimateTokens(msg),
          savedTokens: 0,
          wasBlocked: false,
        });
        return {
          content: [{ type: "text", text: msg }],
          isError: true,
        };
      }

      const readResult = readSavedOutput(parsed.data);
      const tokens = estimateTokens(readResult.text);
      store.recordToolCall({
        sessionId,
        toolName: name,
        rawTokens: tokens,
        trimmedTokens: tokens,
        savedTokens: 0,
        wasBlocked: false,
      });
      logStderr(
        `read_saved_output file="${parsed.data.filePath}" range=${parsed.data.startLine ?? 1}-${parsed.data.endLine ?? "auto"} tokens=${tokens}`,
      );
      return {
        content: [{ type: "text", text: readResult.text }],
        ...(readResult.isError ? { isError: true } : {}),
      };
    }

    callSeq += 1;
    const callId = `call-${String(callSeq).padStart(4, "0")}`;

    const decision = guard.checkBeforeCall(name, args);
    if (!decision.allowed) {
      store.recordToolCall({
        sessionId,
        toolName: name,
        rawTokens: 0,
        trimmedTokens: 0,
        savedTokens: 0,
        wasBlocked: true,
        blockReason: decision.reason,
      });
      logStderr(`BLOCKED tool="${name}" reason=${decision.reason}`);
      return {
        content: [{ type: "text", text: decision.message }],
        isError: true,
      };
    }

    let rawResult: CallToolResult;
    try {
      rawResult = (await client.callTool({
        name,
        arguments: args,
      })) as CallToolResult;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      rawResult = {
        content: [{ type: "text", text: `Error calling upstream tool "${name}": ${errMsg}` }],
        isError: true,
      };
    }

    const isError = isErrorToolResult(rawResult);
    const trimmed = trimToolResult(rawResult, {
      maxChars: options.maxChars,
      sessionId,
      callId,
    });

    guard.recordAfterCall(name, args, isError, trimmed.trimmedTokens);
    store.recordToolCall({
      sessionId,
      toolName: name,
      rawTokens: trimmed.rawTokens,
      trimmedTokens: trimmed.trimmedTokens,
      savedTokens: trimmed.savedTokens,
      wasBlocked: false,
      blockReason: null,
    });

    if (trimmed.wasTrimmed) {
      const pct = trimmed.rawTokens > 0
        ? Math.round((trimmed.savedTokens / trimmed.rawTokens) * 100)
        : 0;
      logStderr(
        `TRIMMED tool="${name}" raw=${trimmed.rawTokens} trimmed=${trimmed.trimmedTokens} saved=${trimmed.savedTokens} (~${pct}%) file="${trimmed.savedFilePath}"`,
      );
    } else {
      logStderr(
        `CALL tool="${name}" tokens=${trimmed.rawTokens} error=${isError} estSpend=$${guard.getEstimatedSpendUsd().toFixed(4)}`,
      );
    }

    return trimmed.result;
  });

  let shuttingDown = false;
  const shutdown = async (exitAfter = false): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;

    try {
      store.endSession(sessionId);
      const summary = store.getReport(sessionId);
      if (summary && summary.totalCalls === 0) {
        logStderr(
          `Probe session ended (${sessionId}): 0 tool calls (hidden from default report; pass --all to view)`,
        );
      } else if (summary) {
        logStderr(
          `Session receipt (${sessionId}): calls=${summary.totalCalls}, ` +
          `tokens=${summary.rawTokens} -> ${summary.trimmedTokens} (saved ${summary.savedTokens}), ` +
          `estUsdSaved=$${summary.estimatedUsdSaved.toFixed(4)}, loopsBlocked=${summary.loopsBlocked}, ` +
          `budgetBlocked=${summary.budgetBlocked}`,
        );
      }
    } catch (err) {
      logStderr(`Failed to finalize session receipt: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await client.close();
    } catch {
      // Best-effort close on shutdown.
    }

    try {
      store.close();
    } catch {
      // Best-effort close on shutdown.
    }

    if (exitAfter) {
      process.exit(0);
    }
  };

  server.onclose = () => {
    void shutdown(false);
  };
  process.stdin.once("end", () => {
    void shutdown(false);
  });
  process.once("SIGINT", () => {
    void shutdown(true);
  });
  process.once("SIGTERM", () => {
    void shutdown(true);
  });

  const serverTransport = new StdioServerTransport();
  await server.connect(serverTransport);

  const spendLabel =
    options.maxSpendUsd !== undefined ? `$${options.maxSpendUsd}` : "unlimited";
  logStderr(
    `Proxy started session=${sessionId} maxChars=${options.maxChars} maxSpend=${spendLabel} rate=$${options.costPerMtokUsd}/MTok cmd="${fullCommand}"`,
  );
}
