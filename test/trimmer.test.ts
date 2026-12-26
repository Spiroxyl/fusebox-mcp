import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  getFuseBoxTempRoot,
  readSavedOutput,
  trimTextOutput,
  trimToolResult,
} from "../src/trimmer.js";

const createdSessionDirs: string[] = [];

function trackSession(sessionId: string): string {
  createdSessionDirs.push(path.join(getFuseBoxTempRoot(), sessionId));
  return sessionId;
}

after(() => {
  for (const dir of createdSessionDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("trimmer", () => {
  it("passes outputs under maxChars through untouched", () => {
    const raw = "hello world\nline 2\nline 3";
    const result = trimTextOutput(raw, {
      maxChars: 4000,
      sessionId: trackSession(`trim-under-${Date.now()}`),
      callId: "call-0001",
    });

    assert.equal(result.wasTrimmed, false);
    assert.equal(result.text, raw);
    assert.equal(result.savedTokens, 0);
    assert.equal(result.rawTokens, result.trimmedTokens);
    assert.equal(result.savedFilePath, undefined);
  });

  it("trims oversized output, persists full text, and preserves buried error lines", () => {
    const sessionId = trackSession(`trim-errors-${Date.now()}`);
    const lines: string[] = [];
    for (let i = 1; i <= 260; i++) {
      if (i === 70) {
        lines.push("2026-12-26T00:01:10Z [ERROR] Database pool exhausted on shard-02");
      } else if (i === 120) {
        lines.push("TypeError: Cannot read properties of undefined (reading 'userId')");
      } else if (i === 165) {
        lines.push("connect ECONNREFUSED 127.0.0.1:5432");
      } else if (i === 200) {
        lines.push("Traceback (most recent call last):");
      } else {
        lines.push(
          `2026-12-26T00:00:${String(i % 60).padStart(2, "0")}Z [INFO] worker-node request-${String(i).padStart(4, "0")} status=200 latency_ms=12`,
        );
      }
    }
    const raw = lines.join("\n");
    assert.ok(raw.length > 15_000, "Fixture should exceed 15,000 chars");

    const trimmed = trimTextOutput(raw, {
      maxChars: 4000,
      sessionId,
      callId: "call-0001",
    });

    assert.equal(trimmed.wasTrimmed, true);
    assert.ok(trimmed.savedFilePath, "Expected savedFilePath to be populated");
    assert.ok(fs.existsSync(trimmed.savedFilePath), "Saved raw output file must exist");
    assert.equal(fs.readFileSync(trimmed.savedFilePath, "utf8"), raw);
    assert.ok(trimmed.trimmedTokens < trimmed.rawTokens);
    assert.ok(trimmed.savedTokens > 0);
    assert.ok(trimmed.text.includes("ERROR"));
    assert.ok(trimmed.text.includes("TypeError"));
    assert.ok(trimmed.text.includes("ECONNREFUSED"));
    assert.ok(trimmed.text.includes("Traceback"));
    assert.ok(
      trimmed.text.includes("[FuseBox] Trimmed") &&
        trimmed.text.includes("Use fusebox_read_saved_output to inspect specific line ranges."),
    );

    const inspected = readSavedOutput({
      filePath: trimmed.savedFilePath,
      startLine: 164,
      endLine: 166,
    });
    assert.notEqual(inspected.isError, true);
    assert.ok(inspected.text.includes("L165: connect ECONNREFUSED 127.0.0.1:5432"));
  });

  it("rejects path traversal and absolute paths outside the FuseBox temp directory", () => {
    const tempRoot = getFuseBoxTempRoot();
    const evilPaths = [
      "../../etc/passwd",
      "..\\..\\Windows\\win.ini",
      path.join(tempRoot, "sess", "..", "..", "outside.txt"),
      path.resolve("package.json"),
      path.join(os.tmpdir(), "fusebox-evil", "leak.txt"),
    ];

    for (const target of evilPaths) {
      const res = readSavedOutput({ filePath: target, startLine: 1, endLine: 10 });
      assert.equal(res.isError, true, `Expected path to be rejected: ${target}`);
      assert.match(res.text, /Access denied/i);
    }
  });

  it("handles empty text cleanly", () => {
    const result = trimTextOutput("", {
      maxChars: 4000,
      sessionId: trackSession(`trim-empty-${Date.now()}`),
      callId: "call-0001",
    });

    assert.equal(result.wasTrimmed, false);
    assert.equal(result.text, "");
    assert.equal(result.rawTokens, 0);
    assert.equal(result.trimmedTokens, 0);
    assert.equal(result.savedTokens, 0);
  });

  it("trims a single 50,000-char minified JSON line with no newlines", () => {
    const sessionId = trackSession(`trim-minified-${Date.now()}`);
    const payload = JSON.stringify({
      items: Array.from({ length: 800 }, (_, i) => ({
        id: i,
        name: `record-entry-${String(i).padStart(4, "0")}`,
        value: `payload-data-${String(i).padStart(4, "0")}-abcdef0123456789`,
      })),
    });
    assert.ok(payload.length >= 50_000, `Expected >= 50000 chars, got ${payload.length}`);
    assert.equal(payload.includes("\n"), false);

    const result = trimTextOutput(payload, {
      maxChars: 4000,
      sessionId,
      callId: "call-0001",
    });

    assert.equal(result.wasTrimmed, true);
    assert.ok(result.text.length < 4000, `Expected trimmed preview < 4000 chars, got ${result.text.length}`);
    assert.ok(result.savedTokens > 11_000, `Expected savedTokens > 11000, got ${result.savedTokens}`);
    assert.ok(result.savedFilePath);
    assert.ok(fs.readFileSync(result.savedFilePath, "utf8").length >= 50_000);
  });

  it("preserves non-text blocks and strips structuredContent when trimming mixed MCP content", () => {
    const sessionId = trackSession(`trim-mixed-${Date.now()}`);
    const imageBlock = {
      type: "image" as const,
      data: "iVBORw0KGgo=",
      mimeType: "image/png",
    };
    const bigText = Array.from({ length: 200 }, (_, i) => `log line ${i + 1}: healthy payload ok`).join("\n");
    const rawResult: CallToolResult = {
      content: [{ type: "text", text: bigText }, imageBlock],
      structuredContent: { huge: bigText },
    };

    const trimmed = trimToolResult(rawResult, {
      maxChars: 4000,
      sessionId,
      callId: "call-0001",
    });

    assert.equal(trimmed.wasTrimmed, true);
    assert.equal(trimmed.result.content.length, 2);
    assert.equal(trimmed.result.content[0].type, "text");
    assert.deepEqual(trimmed.result.content[1], imageBlock);
    assert.equal("structuredContent" in trimmed.result, false);
  });
});
