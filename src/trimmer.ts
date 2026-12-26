import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const DEFAULT_MAX_CHARS = 4000;
export const ERROR_LINE_REGEX =
  /error|fail|exception|traceback|fatal|panic|econnrefused|econnreset|etimedout|enoent|eacces|enotfound/i;
const HEAD_LINES = 20;
const TAIL_LINES = 20;
const MAX_ERROR_LINES = 20;
const MAX_LINE_PREVIEW_CHARS = 240;
const MAX_READ_SPAN_LINES = 400;

export interface TrimTextOptions {
  maxChars: number;
  sessionId: string;
  callId: string;
}

export interface TrimTextResult {
  text: string;
  rawTokens: number;
  trimmedTokens: number;
  savedTokens: number;
  wasTrimmed: boolean;
  savedFilePath?: string;
}

export interface TrimToolResultOutput {
  result: CallToolResult;
  rawTokens: number;
  trimmedTokens: number;
  savedTokens: number;
  wasTrimmed: boolean;
  savedFilePath?: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function getFuseBoxTempRoot(): string {
  return path.join(os.tmpdir(), "fusebox");
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "default";
}

function clipLine(line: string): string {
  if (line.length <= MAX_LINE_PREVIEW_CHARS) {
    return line;
  }
  return `${line.slice(0, MAX_LINE_PREVIEW_CHARS)}... [truncated]`;
}

function takeLinesWithinBudget(lines: string[], budget: number, fromEnd: boolean): string[] {
  if (budget <= 0 || lines.length === 0) {
    return [];
  }
  const ordered = fromEnd ? [...lines].reverse() : lines;
  const chosen: string[] = [];
  let used = 0;

  for (const line of ordered) {
    const addition = line.length + (chosen.length > 0 ? 1 : 0);
    if (used + addition > budget) {
      break;
    }
    chosen.push(line);
    used += addition;
  }

  return fromEnd ? chosen.reverse() : chosen;
}

export function trimTextOutput(rawText: string, opts: TrimTextOptions): TrimTextResult {
  const rawTokens = estimateTokens(rawText);
  if (rawText.length <= opts.maxChars) {
    return {
      text: rawText,
      rawTokens,
      trimmedTokens: rawTokens,
      savedTokens: 0,
      wasTrimmed: false,
    };
  }

  const safeSessionId = sanitizeSegment(opts.sessionId);
  const safeCallId = sanitizeSegment(opts.callId);
  const dir = path.join(getFuseBoxTempRoot(), safeSessionId);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${safeCallId}.txt`);
  fs.writeFileSync(filePath, rawText, "utf8");

  const lines = rawText.split(/\r?\n/);
  const previewBudget = Math.max(1000, opts.maxChars - 250);
  let body = "";

  if (lines.length <= HEAD_LINES + TAIL_LINES) {
    const clipped = lines.map((line, idx) => `L${idx + 1}: ${clipLine(line)}`);
    const header = `--- [Preview (lines 1-${lines.length} of ${lines.length})] ---`;
    const bodyText = clipped.join("\n");
    const combined = `${header}\n${bodyText}`;
    body = combined.length <= previewBudget
      ? combined
      : `${combined.slice(0, previewBudget)}\n... [preview truncated]`;
  } else {
    const headRaw = lines.slice(0, HEAD_LINES).map((line) => clipLine(line));
    const tailStartIdx = lines.length - TAIL_LINES;
    const tailRaw = lines.slice(tailStartIdx).map((line) => clipLine(line));

    const errorMatches: string[] = [];
    let totalErrorMatches = 0;
    for (let i = HEAD_LINES; i < tailStartIdx; i++) {
      if (ERROR_LINE_REGEX.test(lines[i])) {
        totalErrorMatches += 1;
        if (errorMatches.length < MAX_ERROR_LINES) {
          errorMatches.push(`L${i + 1}: ${clipLine(lines[i])}`);
        }
      }
    }

    const buildBody = (headLines: string[], errLines: string[], tailLines: string[]): string => {
      const sections: string[] = [
        `--- [First ${headLines.length} lines] ---`,
        headLines.join("\n"),
      ];

      if (errLines.length > 0) {
        const extra = totalErrorMatches > errLines.length
          ? ` (showing first ${errLines.length} of ${totalErrorMatches})`
          : "";
        sections.push(
          `--- [Matching error lines${extra}] ---`,
          errLines.join("\n"),
        );
      }

      sections.push(
        `--- [Last ${tailLines.length} lines (of ${lines.length} total)] ---`,
        tailLines.join("\n"),
      );

      return sections.join("\n");
    };

    body = buildBody(headRaw, errorMatches, tailRaw);
    if (body.length > previewBudget) {
      // Preserve error lines first, then split the remaining budget evenly between head and tail.
      const errorBudget = Math.floor(previewBudget * 0.4);
      const keptErrors = takeLinesWithinBudget(errorMatches, errorBudget, false);
      const overhead = 160;
      const errorChars = keptErrors.length > 0 ? keptErrors.join("\n").length + 48 : 0;
      const remaining = Math.max(200, previewBudget - overhead - errorChars);
      const half = Math.floor(remaining / 2);

      let keptHead = takeLinesWithinBudget(headRaw, half, false);
      let keptTail = takeLinesWithinBudget(tailRaw, remaining - keptHead.join("\n").length, true);
      if (keptHead.length === 0 && headRaw.length > 0) {
        keptHead = [headRaw[0].slice(0, Math.min(headRaw[0].length, half))];
      }
      if (keptTail.length === 0 && tailRaw.length > 0) {
        keptTail = [tailRaw[tailRaw.length - 1].slice(0, Math.min(tailRaw[tailRaw.length - 1].length, half))];
      }

      body = buildBody(keptHead, keptErrors, keptTail);
      if (body.length > previewBudget) {
        body = `${body.slice(0, previewBudget)}\n... [preview truncated]`;
      }
    }
  }

  const buildFooter = (trimmedTokens: number, savedPct: number): string =>
    `[FuseBox] Trimmed ${rawTokens} -> ${trimmedTokens} est. tokens (saved ~${savedPct}%). Full output saved to ${filePath}. Use fusebox_read_saved_output to inspect specific line ranges.`;

  let trimmedTokens = estimateTokens(`${body}\n\n${buildFooter(0, 0)}`);
  let savedPct = 0;
  let finalText = body;

  for (let pass = 0; pass < 3; pass++) {
    savedPct = rawTokens > 0
      ? Math.max(0, Math.round(((rawTokens - trimmedTokens) / rawTokens) * 100))
      : 0;
    finalText = `${body}\n\n${buildFooter(trimmedTokens, savedPct)}`;
    const nextTokens = estimateTokens(finalText);
    if (nextTokens === trimmedTokens) {
      break;
    }
    trimmedTokens = nextTokens;
  }

  return {
    text: finalText,
    rawTokens,
    trimmedTokens,
    savedTokens: Math.max(0, rawTokens - trimmedTokens),
    wasTrimmed: true,
    savedFilePath: filePath,
  };
}

export function trimToolResult(
  result: CallToolResult,
  opts: TrimTextOptions,
): TrimToolResultOutput {
  const content = Array.isArray(result.content) ? result.content : [];
  const textParts: string[] = [];
  const nonTextItems: CallToolResult["content"] = [];

  for (const item of content) {
    if (item.type === "text") {
      textParts.push(item.text);
    } else {
      nonTextItems.push(item);
    }
  }

  if (textParts.length === 0) {
    return {
      result,
      rawTokens: 0,
      trimmedTokens: 0,
      savedTokens: 0,
      wasTrimmed: false,
    };
  }

  const combinedRawText = textParts.join("\n");
  const trimmed = trimTextOutput(combinedRawText, opts);

  if (!trimmed.wasTrimmed) {
    return {
      result,
      rawTokens: trimmed.rawTokens,
      trimmedTokens: trimmed.trimmedTokens,
      savedTokens: 0,
      wasTrimmed: false,
    };
  }

  const cloned: CallToolResult = {
    ...result,
    content: [{ type: "text", text: trimmed.text }, ...nonTextItems],
  };
  delete (cloned as Record<string, unknown>).structuredContent;

  return {
    result: cloned,
    rawTokens: trimmed.rawTokens,
    trimmedTokens: trimmed.trimmedTokens,
    savedTokens: trimmed.savedTokens,
    wasTrimmed: true,
    savedFilePath: trimmed.savedFilePath,
  };
}

export function readSavedOutput(params: {
  filePath: string;
  startLine?: number;
  endLine?: number;
}): { text: string; isError?: boolean } {
  const resolvedRoot = path.resolve(getFuseBoxTempRoot());
  const resolvedTarget = path.resolve(params.filePath);
  const normRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;

  if (!normTarget.startsWith(rootPrefix)) {
    return {
      text: `[FuseBox] Access denied: "${params.filePath}" is outside ${resolvedRoot}.`,
      isError: true,
    };
  }

  if (!fs.existsSync(resolvedTarget) || !fs.statSync(resolvedTarget).isFile()) {
    return {
      text: `[FuseBox] Saved output file not found: ${resolvedTarget}`,
      isError: true,
    };
  }

  const rawText = fs.readFileSync(resolvedTarget, "utf8");
  const lines = rawText.split(/\r?\n/);
  const totalLines = lines.length;

  const start = Math.max(1, params.startLine ?? 1);
  const requestedEnd = params.endLine ?? Math.min(totalLines, start + 99);

  if (requestedEnd < start) {
    return {
      text: `[FuseBox] Invalid line range: endLine (${requestedEnd}) must be >= startLine (${start}).`,
      isError: true,
    };
  }

  if (start > totalLines) {
    return {
      text: `[FuseBox] startLine (${start}) exceeds total line count (${totalLines}) for ${resolvedTarget}.`,
      isError: true,
    };
  }

  const maxAllowedEnd = start + MAX_READ_SPAN_LINES - 1;
  const actualEnd = Math.min(totalLines, requestedEnd, maxAllowedEnd);
  const formattedLines = lines
    .slice(start - 1, actualEnd)
    .map((line, idx) => `L${start + idx}: ${line}`);

  const headerParts = [`[FuseBox] Lines ${start}-${actualEnd} of ${totalLines} (${resolvedTarget}):`];
  if (requestedEnd > actualEnd && actualEnd < totalLines) {
    headerParts.push(`(Span capped at ${MAX_READ_SPAN_LINES} lines; pass a later startLine to continue.)`);
  }

  return {
    text: `${headerParts.join(" ")}\n${formattedLines.join("\n")}`,
  };
}
