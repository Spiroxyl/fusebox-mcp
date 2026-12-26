import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SessionGuard, hashToolArgs, isErrorToolResult } from "../src/guard.js";

describe("guard", () => {
  it("hashes canonically equivalent JSON arguments identically", () => {
    assert.equal(hashToolArgs({ a: 1, b: 2 }), hashToolArgs({ b: 2, a: 1 }));
    assert.equal(
      hashToolArgs({ x: [1, 2], nested: { b: true, a: false } }),
      hashToolArgs({ nested: { a: false, b: true }, x: [1, 2] }),
    );
    assert.notEqual(hashToolArgs({ a: 1, b: 2 }), hashToolArgs({ a: 1, b: 3 }));
  });

  it("detects error tool results without flagging normal log dumps", () => {
    assert.equal(
      isErrorToolResult({ content: [{ type: "text", text: "ok" }], isError: true }),
      true,
    );
    assert.equal(
      isErrorToolResult({ content: [{ type: "text", text: "Error: connection lost" }] }),
      true,
    );
    assert.equal(
      isErrorToolResult({ content: [{ type: "text", text: '{"error":"boom"}' }] }),
      true,
    );
    assert.equal(
      isErrorToolResult({
        content: [
          {
            type: "text",
            text: "INFO start\nINFO request ok\nERROR buried line\nINFO done",
          },
        ],
      }),
      false,
    );
  });

  it("allows attempts #1-#3, blocks #4-#6 with incrementing counters, and resets on success", () => {
    const guard = new SessionGuard();
    const args = { endpoint: "/charge" };

    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.deepEqual(guard.checkBeforeCall("billing", args), { allowed: true });
      guard.recordAfterCall("billing", args, true, 20);
    }

    for (const blockedAttempt of [4, 5, 6]) {
      const decision = guard.checkBeforeCall("billing", args);
      assert.equal(decision.allowed, false);
      if (!decision.allowed) {
        assert.equal(decision.reason, "loop_detected");
        assert.ok(
          decision.message.includes(`(attempt #${blockedAttempt} blocked)`),
          `Expected (attempt #${blockedAttempt} blocked) in: ${decision.message}`,
        );
      }
    }

    // Different args on the same tool are allowed and reset the loop counter on success.
    const differentArgs = { endpoint: "/status" };
    assert.deepEqual(guard.checkBeforeCall("billing", differentArgs), { allowed: true });
    guard.recordAfterCall("billing", differentArgs, false, 10);
    assert.deepEqual(guard.checkBeforeCall("billing", args), { allowed: true });

    // Build up another 3 failures, then reset via success on a different tool.
    for (let attempt = 1; attempt <= 3; attempt++) {
      guard.recordAfterCall("billing", args, true, 20);
    }
    const blockedAgain = guard.checkBeforeCall("billing", args);
    assert.equal(blockedAgain.allowed, false);

    assert.deepEqual(guard.checkBeforeCall("health", {}), { allowed: true });
    guard.recordAfterCall("health", {}, false, 5);
    assert.deepEqual(guard.checkBeforeCall("billing", args), { allowed: true });
  });

  it("blocks further calls once cumulative spend reaches --max-spend", () => {
    const guard = new SessionGuard({
      maxSpendUsd: 0.003,
      costPerMtokUsd: 3.0,
    });

    assert.deepEqual(guard.checkBeforeCall("read_file", { p: "a" }), { allowed: true });
    guard.recordAfterCall("read_file", { p: "a" }, false, 500);
    assert.equal(guard.getEstimatedSpendUsd(), 0.0015);
    assert.deepEqual(guard.checkBeforeCall("read_file", { p: "b" }), { allowed: true });

    guard.recordAfterCall("read_file", { p: "b" }, false, 600);
    assert.ok(guard.getEstimatedSpendUsd() >= 0.003);

    const decision = guard.checkBeforeCall("read_file", { p: "c" });
    assert.equal(decision.allowed, false);
    if (!decision.allowed) {
      assert.equal(decision.reason, "budget_exceeded");
      assert.ok(decision.message.includes("FuseBox Budget Guard"));
    }
  });
});
