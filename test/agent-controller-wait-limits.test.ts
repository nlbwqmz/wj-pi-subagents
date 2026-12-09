import assert from "node:assert/strict";
import test from "node:test";
import { AgentController } from "../src/agent-controller.ts";
import { TreeController } from "../src/tree-controller.ts";
import { DEFAULT_WAIT_LIMITS } from "../src/wait-limits.ts";

/** 不存在但格式合法的直接子代理，用来让等待在登记前终止。 */
const MISSING_AGENT_ID = "0c490542-8355-4df3-922d-994800000000";

function makeController(
  options: {
    readonly waitLimits?: { readonly minMs: number; readonly maxMs: number };
  } = {},
): AgentController {
  const tree = new TreeController({
    config: {
      maxDepth: 3,
      maxChildrenPerAgent: 4,
      maxAgentsPerTree: 8,
    },
  });
  return new AgentController({
    tree,
    allowUnvalidatedTemplates: true,
    createSupervisor: () => {
      throw new Error("测试不应启动监督器");
    },
    ...(options.waitLimits === undefined ? {} : { waitLimits: options.waitLimits }),
  });
}

test("默认等待策略取内置上下限的中点", () => {
  const controller = makeController();
  assert.deepEqual(controller.getWaitLimits(), { minMs: 10_000, maxMs: 600_000 });
  assert.deepEqual(controller.getWaitLimits(), DEFAULT_WAIT_LIMITS);
  assert.equal(controller.getWaitTimeoutMs(), 305_000);
});

test("自定义等待上下限派生默认值并约束 wait_agent 参数", async () => {
  const controller = makeController({ waitLimits: { minMs: 20_000, maxMs: 40_000 } });
  assert.deepEqual(controller.getWaitLimits(), { minMs: 20_000, maxMs: 40_000 });
  assert.equal(controller.getWaitTimeoutMs(), 30_000);

  for (const timeout of [20_000, 30_000, 40_000]) {
    const result = await controller.waitAgents({
      agent_ids: [MISSING_AGENT_ID],
      timeout_ms: timeout,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.code, "agent_not_found");
  }

  for (const timeout of [19_999, 40_001]) {
    const result = await controller.waitAgents({
      agent_ids: [MISSING_AGENT_ID],
      timeout_ms: timeout,
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error.code, "invalid_argument");
      assert.deepEqual(result.error.details, {
        field: "timeout_ms",
        reason: "out_of_range",
        min: 20_000,
        max: 40_000,
        received: timeout,
      });
    }
  }
});

test("固定等待上下限派生同值默认值", () => {
  const controller = makeController({ waitLimits: { minMs: 30_000, maxMs: 30_000 } });
  assert.equal(controller.getWaitTimeoutMs(), 30_000);
});

test("构造时拒绝非法等待上下限", () => {
  for (const waitLimits of [
    { minMs: 40_000, maxMs: 20_000 },
    { minMs: 9_999, maxMs: 40_000 },
    { minMs: 20_000, maxMs: 1_800_001 },
    { minMs: 20_000.5, maxMs: 40_000 },
  ]) {
    assert.throws(() => makeController({ waitLimits }), TypeError);
  }
});
