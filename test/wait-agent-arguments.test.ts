import assert from "node:assert/strict";
import test from "node:test";
import {
  isValidWaitAgentTimeout,
  normalizeWaitAgentArgumentIssue,
  normalizeWaitAgentInput,
  parseWaitAgentInput,
  parseWaitAgentToolInput,
  waitAgentArgumentIssueMessage,
} from "../src/wait-agent-arguments.ts";
import { WAIT_LIMITS_ENVELOPE } from "../src/wait-limits.ts";

const AGENT_ID = "550e8400-e29b-41d4-a716-446655440000";
const CUSTOM_LIMITS = Object.freeze({ minMs: 20_000, maxMs: 40_000 });
const FIXED_LIMITS = Object.freeze({ minMs: 30_000, maxMs: 30_000 });

test("自定义等待上下限下接受区间内 timeout 并拒绝越界值", () => {
  for (const timeout of [20_000, 30_000, 40_000]) {
    const parsed = parseWaitAgentInput(
      { agent_ids: [AGENT_ID], timeout_ms: timeout },
      CUSTOM_LIMITS,
    );
    assert.deepEqual(parsed, {
      ok: true,
      value: { agent_ids: [AGENT_ID], timeout_ms: timeout },
    });
    assert.equal(isValidWaitAgentTimeout(timeout, CUSTOM_LIMITS), true);
  }

  for (const [timeout, received] of [[19_999, 19_999], [40_001, 40_001]] as const) {
    const parsed = parseWaitAgentInput(
      { agent_ids: [AGENT_ID], timeout_ms: timeout },
      CUSTOM_LIMITS,
    );
    assert.equal(parsed.ok, false);
    if (!parsed.ok) {
      assert.deepEqual(parsed.issue, {
        field: "timeout_ms",
        reason: "out_of_range",
        min: 20_000,
        max: 40_000,
        received,
      });
    }
    assert.equal(isValidWaitAgentTimeout(timeout, CUSTOM_LIMITS), false);
  }
});

test("固定等待上下限只接受唯一值并生成固定值文案", () => {
  const parsed = parseWaitAgentInput(
    { agent_ids: [AGENT_ID], timeout_ms: 30_000 },
    FIXED_LIMITS,
  );
  assert.equal(parsed.ok, true);

  const rejected = parseWaitAgentInput(
    { agent_ids: [AGENT_ID], timeout_ms: 29_999 },
    FIXED_LIMITS,
  );
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.deepEqual(rejected.issue, {
      field: "timeout_ms",
      reason: "out_of_range",
      min: 30_000,
      max: 30_000,
      received: 29_999,
    });
    assert.equal(
      waitAgentArgumentIssueMessage(rejected.issue),
      "wait_agent.timeout_ms must be 30000",
    );
  }
});

test("工具入口在自定义边界下保留字符串兼容与 null 省略语义", () => {
  const parsedString = parseWaitAgentToolInput(
    { agent_ids: [AGENT_ID], timeout_ms: "30000" },
    CUSTOM_LIMITS,
  );
  assert.deepEqual(parsedString, {
    ok: true,
    value: { agent_ids: [AGENT_ID], timeout_ms: 30_000 },
  });

  const parsedNull = parseWaitAgentToolInput(
    { agent_ids: [AGENT_ID], timeout_ms: null },
    CUSTOM_LIMITS,
  );
  assert.deepEqual(parsedNull, {
    ok: true,
    value: { agent_ids: [AGENT_ID] },
  });

  assert.deepEqual(
    normalizeWaitAgentInput({ agent_ids: [AGENT_ID], timeout_ms: 20_000 }, CUSTOM_LIMITS),
    { agent_ids: [AGENT_ID], timeout_ms: 20_000 },
  );
  assert.equal(
    normalizeWaitAgentInput({ agent_ids: [AGENT_ID], timeout_ms: 10_000 }, CUSTOM_LIMITS),
    undefined,
  );
});

test("动态越界诊断接受合法边界对并拒绝不可信组合", () => {
  const valid = {
    field: "timeout_ms",
    reason: "out_of_range",
    min: 20_000,
    max: 40_000,
    received: 10_000,
  };
  assert.deepEqual(normalizeWaitAgentArgumentIssue(valid), valid);

  const atEnvelopeMinimum = {
    field: "timeout_ms",
    reason: "out_of_range",
    min: WAIT_LIMITS_ENVELOPE.min,
    max: WAIT_LIMITS_ENVELOPE.min,
    received: WAIT_LIMITS_ENVELOPE.min - 1,
  };
  assert.deepEqual(normalizeWaitAgentArgumentIssue(atEnvelopeMinimum), atEnvelopeMinimum);

  const atEnvelopeMaximum = {
    field: "timeout_ms",
    reason: "out_of_range",
    min: 20_000,
    max: WAIT_LIMITS_ENVELOPE.max,
    received: WAIT_LIMITS_ENVELOPE.max + 1,
  };
  assert.deepEqual(normalizeWaitAgentArgumentIssue(atEnvelopeMaximum), atEnvelopeMaximum);

  const rejected = [
    // min > max
    { field: "timeout_ms", reason: "out_of_range", min: 40_000, max: 20_000, received: 10_000 },
    // 超出硬边界下界
    { field: "timeout_ms", reason: "out_of_range", min: 9_999, max: 40_000, received: 1 },
    // 超出硬边界上界
    { field: "timeout_ms", reason: "out_of_range", min: 20_000, max: 1_800_001, received: 10_000 },
    // received 未越过区间
    { field: "timeout_ms", reason: "out_of_range", min: 20_000, max: 40_000, received: 20_000 },
    { field: "timeout_ms", reason: "out_of_range", min: 20_000, max: 40_000, received: 40_000 },
    // 非安全整数
    { field: "timeout_ms", reason: "out_of_range", min: 20_000, max: 40_000, received: 19_999.5 },
    // 键不精确
    {
      field: "timeout_ms",
      reason: "out_of_range",
      min: 20_000,
      max: 40_000,
      received: 10_000,
      extra: true,
    },
    { field: "timeout_ms", reason: "out_of_range", min: 20_000, max: 40_000 },
  ];
  for (const value of rejected) assert.equal(normalizeWaitAgentArgumentIssue(value), undefined);
});

test("越界诊断文案按动态边界生成", () => {
  assert.equal(
    waitAgentArgumentIssueMessage({
      field: "timeout_ms",
      reason: "out_of_range",
      min: 20_000,
      max: 40_000,
      received: 10_000,
    }),
    "wait_agent.timeout_ms must be an integer between 20000 and 40000",
  );
  // not_integer 没有动态边界，保持默认区间文案。
  assert.equal(
    waitAgentArgumentIssueMessage({ field: "timeout_ms", reason: "not_integer" }),
    "wait_agent.timeout_ms must be an integer between 10000 and 600000",
  );
});
