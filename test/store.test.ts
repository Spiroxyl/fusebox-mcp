import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { FuseBoxStore } from "../src/store.js";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fusebox-store-test-"));
const dbPath = path.join(tempDir, "test.db");

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("store", () => {
  it("filters 0-call probes, aggregates tokens/USD accurately, and resets cleanly", () => {
    const store = new FuseBoxStore(dbPath);
    try {
      store.createSession({
        sessionId: "active-1",
        command: "npx server-a",
        maxChars: 4000,
        costPerMtokUsd: 3.0,
      });
      store.createSession({
        sessionId: "active-2",
        command: "npx server-b",
        maxChars: 4000,
        costPerMtokUsd: 6.0,
      });
      store.createSession({
        sessionId: "probe-1",
        command: "npx server-c",
        maxChars: 4000,
        costPerMtokUsd: 3.0,
      });
      store.createSession({
        sessionId: "probe-2",
        command: "npx server-d",
        maxChars: 4000,
        costPerMtokUsd: 3.0,
      });

      // active-1 ($3/MTok): trimmed call + loop block + budget block
      store.recordToolCall({
        sessionId: "active-1",
        toolName: "dump_logs",
        rawTokens: 20_000,
        trimmedTokens: 1_000,
        savedTokens: 19_000,
        wasBlocked: false,
      });
      store.recordToolCall({
        sessionId: "active-1",
        toolName: "always_fail",
        rawTokens: 0,
        trimmedTokens: 0,
        savedTokens: 0,
        wasBlocked: true,
        blockReason: "loop_detected",
      });
      store.recordToolCall({
        sessionId: "active-1",
        toolName: "dump_logs",
        rawTokens: 0,
        trimmedTokens: 0,
        savedTokens: 0,
        wasBlocked: true,
        blockReason: "budget_exceeded",
      });

      // active-2 ($6/MTok): pass-through call
      store.recordToolCall({
        sessionId: "active-2",
        toolName: "read_small",
        rawTokens: 500,
        trimmedTokens: 500,
        savedTokens: 0,
        wasBlocked: false,
      });

      assert.equal(store.getReport("does-not-exist"), null);

      const defaultReport = store.getReport();
      assert.ok(defaultReport);
      assert.equal(defaultReport.sessionCount, 2);
      assert.equal(defaultReport.hiddenEmptySessions, 2);
      assert.equal(defaultReport.totalCalls, 4);
      assert.equal(defaultReport.rawTokens, 20_500);
      assert.equal(defaultReport.trimmedTokens, 1_500);
      assert.equal(defaultReport.savedTokens, 19_000);
      // spend = (1000 * 3 + 500 * 6) / 1_000_000 = 0.006
      // saved = (19000 * 3) / 1_000_000 = 0.057
      assert.ok(Math.abs(defaultReport.estimatedSpendUsd - 0.006) < 1e-9);
      assert.ok(Math.abs(defaultReport.estimatedUsdSaved - 0.057) < 1e-9);
      assert.equal(defaultReport.loopsBlocked, 1);
      assert.equal(defaultReport.budgetBlocked, 1);
      assert.equal(defaultReport.totalBlocked, 2);
      assert.equal(store.listRecentSessions(10).length, 2);

      const allReport = store.getReport(undefined, { includeEmpty: true });
      assert.ok(allReport);
      assert.equal(allReport.sessionCount, 4);
      assert.equal(allReport.hiddenEmptySessions, 0);
      assert.equal(store.listRecentSessions(10, { includeEmpty: true }).length, 4);

      const resetCounts = store.reset();
      assert.deepEqual(resetCounts, { sessionsDeleted: 4, toolCallsDeleted: 4 });

      const emptyReport = store.getReport(undefined, { includeEmpty: true });
      assert.ok(emptyReport);
      assert.equal(emptyReport.sessionCount, 0);
      assert.equal(emptyReport.totalCalls, 0);
    } finally {
      store.close();
    }
  });
});
