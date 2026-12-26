import crypto from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const DEFAULT_COST_PER_MTOK_USD = 3.0;
export const DEFAULT_LOOP_THRESHOLD = 4;

const ERROR_PREFIX_REGEX = /^(error|failed|failure|exception|fatal|traceback)\b[:\s-]?/i;

export interface SessionGuardConfig {
  maxSpendUsd?: number;
  costPerMtokUsd?: number;
  loopThreshold?: number;
}

export type GuardDecision =
  | { allowed: true }
  | { allowed: false; reason: "budget_exceeded" | "loop_detected"; message: string };

function canonicalizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, seen));
  }

  const sorted: Record<string, unknown> = {};
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) {
      sorted[key] = canonicalizeValue(record[key], seen);
    }
  }
  return sorted;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value ?? {}, new WeakSet<object>()));
}

export function hashToolArgs(args: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(args ?? {})).digest("hex");
}

export function isErrorToolResult(result: CallToolResult): boolean {
  if (result.isError === true) {
    return true;
  }

  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter((item): item is { type: "text"; text: string } => item.type === "text")
    .map((item) => item.text)
    .join("\n")
    .trim();

  if (!text) {
    return false;
  }

  if (ERROR_PREFIX_REGEX.test(text)) {
    return true;
  }

  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Boolean(obj.error) || obj.isError === true || obj.ok === false) {
          return true;
        }
      }
    } catch {
      // Not a standalone JSON object (e.g. newline-delimited log stream).
    }
  }

  return false;
}

export class SessionGuard {
  private readonly maxSpendUsd?: number;
  private readonly costPerMtokUsd: number;
  private readonly loopThreshold: number;
  private cumulativeTokens = 0;
  private lastFailSignature: string | null = null;
  private consecutiveFailCount = 0;

  constructor(config: SessionGuardConfig = {}) {
    this.maxSpendUsd = config.maxSpendUsd;
    this.costPerMtokUsd = config.costPerMtokUsd ?? DEFAULT_COST_PER_MTOK_USD;
    this.loopThreshold = config.loopThreshold ?? DEFAULT_LOOP_THRESHOLD;
  }

  public getEstimatedSpendUsd(): number {
    return (this.cumulativeTokens / 1_000_000) * this.costPerMtokUsd;
  }

  public checkBeforeCall(toolName: string, args: unknown): GuardDecision {
    if (this.maxSpendUsd !== undefined) {
      const spend = this.getEstimatedSpendUsd();
      if (spend >= this.maxSpendUsd) {
        return {
          allowed: false,
          reason: "budget_exceeded",
          message:
            `[FuseBox Budget Guard] Blocked tool call "${toolName}": estimated session spend ` +
            `($${spend.toFixed(4)}) has reached or exceeded the configured cap ` +
            `($${this.maxSpendUsd.toFixed(4)} at $${this.costPerMtokUsd}/MTok). ` +
            `Inform the user or raise --max-spend to continue.`,
        };
      }
    }

    const sig = `${toolName}:${hashToolArgs(args)}`;
    if (
      this.lastFailSignature === sig &&
      this.consecutiveFailCount >= this.loopThreshold - 1
    ) {
      const priorCount = this.consecutiveFailCount;
      this.consecutiveFailCount += 1;
      return {
        allowed: false,
        reason: "loop_detected",
        message:
          `[FuseBox Loop Breaker] Short-circuited "${toolName}" without executing the child server: ` +
          `this identical call already failed ${priorCount} consecutive times ` +
          `(attempt #${this.consecutiveFailCount} blocked). Stop retrying the same arguments, ` +
          `try a different approach, or ask the user for help.`,
      };
    }

    return { allowed: true };
  }

  public recordAfterCall(
    toolName: string,
    args: unknown,
    isError: boolean,
    trimmedTokens: number,
  ): void {
    this.cumulativeTokens += Math.max(0, trimmedTokens);
    const sig = `${toolName}:${hashToolArgs(args)}`;

    if (isError) {
      if (this.lastFailSignature === sig) {
        this.consecutiveFailCount += 1;
      } else {
        this.lastFailSignature = sig;
        this.consecutiveFailCount = 1;
      }
    } else {
      this.lastFailSignature = null;
      this.consecutiveFailCount = 0;
    }
  }
}
