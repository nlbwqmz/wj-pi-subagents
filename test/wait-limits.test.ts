import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_WAIT_LIMITS,
  WAIT_LIMITS_ENVELOPE,
  defaultWaitTimeoutMs,
  isValidWaitLimits,
  isValidWaitTimeout,
  sameWaitLimits,
  sameWaitPolicy,
  waitPolicyOf,
} from "../src/wait-limits.ts";

test("默认等待时长取上下限中点并向上取整", () => {
  assert.equal(defaultWaitTimeoutMs({ minMs: 10_000, maxMs: 600_000 }), 305_000);
  // 奇数和：30001 / 2 = 15000.5，向上取整为 15001。
  assert.equal(defaultWaitTimeoutMs({ minMs: 10_001, maxMs: 20_000 }), 15_001);
  assert.equal(defaultWaitTimeoutMs({ minMs: 10_000, maxMs: 20_001 }), 15_001);
  // min === max 表示固定等待时间。
  assert.equal(defaultWaitTimeoutMs({ minMs: 30_000, maxMs: 30_000 }), 30_000);
  assert.equal(defaultWaitTimeoutMs(DEFAULT_WAIT_LIMITS), 305_000);
});

test("等待策略由扁平配置派生上下限与默认值", () => {
  assert.deepEqual(
    waitPolicyOf({ waitTimeoutMinMs: 20_000, waitTimeoutMaxMs: 40_000 }),
    { minMs: 20_000, maxMs: 40_000, defaultMs: 30_000 },
  );
  assert.equal(
    waitPolicyOf({ waitTimeoutMinMs: 10_001, waitTimeoutMaxMs: 20_000 }).defaultMs,
    15_001,
  );
  assert.deepEqual(
    waitPolicyOf({ waitTimeoutMinMs: 30_000, waitTimeoutMaxMs: 30_000 }),
    { minMs: 30_000, maxMs: 30_000, defaultMs: 30_000 },
  );
});

test("等待上下限与等待策略按值比较", () => {
  assert.equal(sameWaitLimits(DEFAULT_WAIT_LIMITS, { minMs: 10_000, maxMs: 600_000 }), true);
  assert.equal(sameWaitLimits(DEFAULT_WAIT_LIMITS, { minMs: 10_001, maxMs: 600_000 }), false);
  assert.equal(sameWaitLimits(DEFAULT_WAIT_LIMITS, { minMs: 10_000, maxMs: 600_001 }), false);

  const policy = waitPolicyOf({ waitTimeoutMinMs: 20_000, waitTimeoutMaxMs: 40_000 });
  assert.equal(sameWaitPolicy(policy, {
    minMs: 20_000,
    maxMs: 40_000,
    defaultMs: 30_000,
  }), true);
  assert.equal(sameWaitPolicy(policy, {
    minMs: 20_000,
    maxMs: 40_000,
    defaultMs: 30_001,
  }), false);
  assert.equal(sameWaitPolicy(policy, {
    minMs: 20_000,
    maxMs: 40_001,
    defaultMs: 30_000,
  }), false);
});

test("等待上下限只接受硬边界内的安全整数且最小不大于最大", () => {
  assert.equal(isValidWaitLimits({ minMs: 10_000, maxMs: 600_000 }), true);
  assert.equal(isValidWaitLimits({ minMs: 10_000, maxMs: 10_000 }), true);
  assert.equal(isValidWaitLimits({ minMs: 1_800_000, maxMs: 1_800_000 }), true);
  assert.equal(isValidWaitLimits({ minMs: 9_999, maxMs: 600_000 }), false);
  assert.equal(isValidWaitLimits({ minMs: 10_000, maxMs: 1_800_001 }), false);
  assert.equal(isValidWaitLimits({ minMs: 20_000.5, maxMs: 40_000 }), false);
  assert.equal(isValidWaitLimits({ minMs: 40_000, maxMs: 20_000 }), false);
  assert.equal(isValidWaitLimits({ minMs: "10000", maxMs: 600_000 }), false);
  assert.equal(isValidWaitLimits({ minMs: 10_000 }), false);
  assert.equal(isValidWaitLimits(null), false);
  assert.equal(isValidWaitLimits([10_000, 600_000]), false);

  const hostile = Object.defineProperty({}, "minMs", {
    get(): never {
      throw new Error("不该读取动态属性");
    },
  });
  assert.equal(isValidWaitLimits(hostile), false);
});

test("显式等待值必须落在当前上下限内", () => {
  assert.equal(isValidWaitTimeout(10_000), true);
  assert.equal(isValidWaitTimeout(305_000), true);
  assert.equal(isValidWaitTimeout(600_000), true);
  assert.equal(isValidWaitTimeout(9_999), false);
  assert.equal(isValidWaitTimeout(600_001), false);
  assert.equal(isValidWaitTimeout(10_000.5), false);
  assert.equal(isValidWaitTimeout("30000"), false);
  assert.equal(isValidWaitTimeout(Number.NaN), false);

  const fixed = { minMs: 30_000, maxMs: 30_000 };
  assert.equal(isValidWaitTimeout(30_000, fixed), true);
  assert.equal(isValidWaitTimeout(29_999, fixed), false);
  assert.equal(isValidWaitTimeout(30_001, fixed), false);

  const custom = { minMs: 20_000, maxMs: 40_000 };
  assert.equal(isValidWaitTimeout(20_000, custom), true);
  assert.equal(isValidWaitTimeout(40_000, custom), true);
  assert.equal(isValidWaitTimeout(19_999, custom), false);
  assert.equal(isValidWaitTimeout(40_001, custom), false);
});

test("等待硬边界与内置上下限保持既有兼容值", () => {
  assert.deepEqual(WAIT_LIMITS_ENVELOPE, { min: 10_000, max: 1_800_000 });
  assert.deepEqual(DEFAULT_WAIT_LIMITS, { minMs: 10_000, maxMs: 600_000 });
});
