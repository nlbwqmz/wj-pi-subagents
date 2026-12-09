import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentController,
  type AgentSupervisor,
  type AgentSupervisorFactoryInput,
} from "../src/agent-controller.ts";
import { ParentWaitBatchCoordinator } from "../src/parent-wait-batch-coordinator.ts";
import type {
  RpcSupervisorCommandResult,
  RpcSupervisorEvent,
  RpcSupervisorInterruptResult,
  RpcSupervisorStartupResult,
  RpcSupervisorTerminationResult,
} from "../src/rpc-supervisor.ts";
import {
  ROOT_TREE_ACTOR,
  TreeController,
} from "../src/tree-controller.ts";

const FIRST_AGENT_ID = "550e8400-e29b-41d4-a716-446655440000";
const SECOND_AGENT_ID = "550e8400-e29b-41d4-a716-446655440001";

class BatchTestSupervisor implements AgentSupervisor {
  private readonly listeners = new Set<(event: RpcSupervisorEvent) => void>();
  private readonly agentId: string;
  private readonly tree: TreeController;
  private readonly input: AgentSupervisorFactoryInput;

  constructor(
    agentId: string,
    tree: TreeController,
    input: AgentSupervisorFactoryInput,
  ) {
    this.agentId = agentId;
    this.tree = tree;
    this.input = input;
  }

  start(): Promise<RpcSupervisorStartupResult> {
    const reserved = this.tree.reserveStartingChild(ROOT_TREE_ACTOR, this.input.reservation);
    assert.equal(reserved.ok, true);
    this.tree.applyLifecycleEvent(this.agentId, {
      type: "startup_ready",
      expected_generation: 0,
    });
    return Promise.resolve({ ok: true, agent_id: this.agentId, state: "idle" });
  }

  sendMessage(_message: string): Promise<RpcSupervisorCommandResult> {
    return Promise.resolve({ ok: true, accepted: true });
  }

  interrupt(): Promise<RpcSupervisorInterruptResult> {
    return Promise.resolve({ ok: true, accepted: true, changed: true });
  }

  terminate(): Promise<RpcSupervisorTerminationResult> {
    return Promise.resolve({
      ok: true,
      agent_id: this.agentId,
      state: "terminated",
      cleanup: "confirmed",
    });
  }

  onEvent(listener: (event: RpcSupervisorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  wasForcedTerminationUsed(): boolean {
    return false;
  }
}

function makeController(): {
  readonly controller: AgentController;
  readonly tree: TreeController;
} {
  const agentIds = [FIRST_AGENT_ID, SECOND_AGENT_ID];
  let allocated = 0;
  let supervised = 0;
  const tree = new TreeController({
    config: {
      maxDepth: 3,
      maxChildrenPerAgent: 4,
      maxAgentsPerTree: 8,
    },
    idFactory: () => agentIds[allocated++]!,
  });
  const controller = new AgentController({
    tree,
    allowUnvalidatedTemplates: true,
    createSupervisor: (input) => new BatchTestSupervisor(agentIds[supervised++]!, tree, input),
  });
  return { controller, tree };
}

function generation(tree: TreeController, agentId: string): number {
  const result = tree.getLifecycleGeneration(agentId);
  assert.equal(result.ok, true);
  return result.data;
}

function batchContext(): unknown {
  return {
    sessionManager: {
      getBranch: () => [{
        type: "message",
        id: "assistant-message-1",
        message: {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "wait-call-1",
            name: "wait_agent",
            arguments: { agent_ids: [FIRST_AGENT_ID], timeout_ms: "30000" },
          }, {
            type: "toolCall",
            id: "wait-call-2",
            name: "wait_agent",
            arguments: { agent_ids: [SECOND_AGENT_ID], timeout_ms: "30000" },
          }],
        },
      }],
    },
  };
}

function customBatchContext(
  firstIds: readonly string[],
  secondIds: readonly string[],
): unknown {
  return {
    sessionManager: {
      getBranch: () => [{
        type: "message",
        id: "assistant-message-large",
        message: {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "wait-call-large-1",
            name: "wait_agent",
            arguments: { agent_ids: firstIds, timeout_ms: "30000" },
          }, {
            type: "toolCall",
            id: "wait-call-large-2",
            name: "wait_agent",
            arguments: { agent_ids: secondIds, timeout_ms: "30000" },
          }],
        },
      }],
    },
  };
}

function stubController(
  waitAgents: (input: unknown, signal?: AbortSignal) => Promise<unknown>,
  limits: { readonly minMs: number; readonly maxMs: number } = {
    minMs: 10_000,
    maxMs: 600_000,
  },
): AgentController {
  return {
    waitAgents,
    getAgentStatus: () => ({ ok: true, data: {} }),
    getWaitTimeoutMs: () => 60_000,
    getWaitLimits: () => limits,
  } as unknown as AgentController;
}

function generatedAgentId(index: number): string {
  return `00000000-0000-0000-0000-${index.toString(16).padStart(12, "0")}`;
}

test("wait_agent 批次 timeout 按各调用重投影目标 ID", async () => {
  const calls: unknown[] = [];
  const controller = stubController(async (input) => {
    calls.push(input);
    const value = input as { readonly agent_ids: readonly string[] };
    return {
      ok: true,
      data: { agent_ids: value.agent_ids, outcome: "timeout" },
    };
  });
  const coordinator = new ParentWaitBatchCoordinator();
  const context = batchContext();
  const first = coordinator.wait(
    controller,
    "wait-call-1",
    { agent_ids: [FIRST_AGENT_ID], timeout_ms: 30_000 },
    undefined,
    context,
  );
  const second = coordinator.wait(
    controller,
    "wait-call-2",
    { agent_ids: [SECOND_AGENT_ID], timeout_ms: 30_000 },
    undefined,
    context,
  );
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(calls.length, 1);
  assert.equal(
    (calls[0] as { readonly timeout_ms?: number } | undefined)?.timeout_ms,
    30_000,
  );
  assert.equal(firstResult.ok, true);
  assert.equal(secondResult.ok, true);
  if (firstResult.ok) assert.deepEqual(firstResult.data, {
    agent_ids: [FIRST_AGENT_ID],
    outcome: "timeout",
  });
  if (secondResult.ok) assert.deepEqual(secondResult.data, {
    agent_ids: [SECOND_AGENT_ID],
    outcome: "timeout",
  });
});

test("wait_agent 批次 union 超过目标上限时退回独立调用", async () => {
  const firstIds = Array.from({ length: 64 }, (_, index) => generatedAgentId(index));
  const secondIds = Array.from({ length: 64 }, (_, index) => generatedAgentId(index + 64));
  const calls: unknown[] = [];
  const controller = stubController(async (input) => {
    calls.push(input);
    const value = input as { readonly agent_ids: readonly string[] };
    return {
      ok: true,
      data: { agent_ids: value.agent_ids, outcome: "timeout" },
    };
  });
  const coordinator = new ParentWaitBatchCoordinator();
  const result = await coordinator.wait(
    controller,
    "wait-call-large-1",
    { agent_ids: firstIds, timeout_ms: 30_000 },
    undefined,
    customBatchContext(firstIds, secondIds),
  );

  assert.equal(calls.length, 1);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.data.outcome, "timeout");
    assert.deepEqual(result.data.agent_ids, firstIds);
  }
});

test("wait_agent 批次取各调用最小超时且默认值来自控制器", async () => {
  const calls: Array<{ readonly agent_ids: readonly string[]; readonly timeout_ms?: number }> = [];
  const controller = stubController(async (input) => {
    const value = input as { readonly agent_ids: readonly string[]; readonly timeout_ms?: number };
    calls.push(value);
    return {
      ok: true,
      data: { agent_ids: value.agent_ids, outcome: "timeout" },
    };
  });
  const coordinator = new ParentWaitBatchCoordinator();
  const context = {
    sessionManager: {
      getBranch: () => [{
        type: "message",
        id: "assistant-message-min-timeout",
        message: {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "wait-call-min-1",
            name: "wait_agent",
            arguments: { agent_ids: [FIRST_AGENT_ID], timeout_ms: "40000" },
          }, {
            type: "toolCall",
            id: "wait-call-min-2",
            name: "wait_agent",
            arguments: { agent_ids: [SECOND_AGENT_ID], timeout_ms: "20000" },
          }],
        },
      }],
    },
  };

  const first = coordinator.wait(
    controller,
    "wait-call-min-1",
    { agent_ids: [FIRST_AGENT_ID], timeout_ms: 40_000 },
    undefined,
    context,
  );
  const second = coordinator.wait(
    controller,
    "wait-call-min-2",
    { agent_ids: [SECOND_AGENT_ID], timeout_ms: 20_000 },
    undefined,
    context,
  );
  await Promise.all([first, second]);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.timeout_ms, 20_000);
  assert.deepEqual(calls[0]?.agent_ids, [FIRST_AGENT_ID, SECOND_AGENT_ID]);

  // 省略 timeout 的批次仍取控制器派生的默认等待时长。
  const defaultContext = {
    sessionManager: {
      getBranch: () => [{
        type: "message",
        id: "assistant-message-default-timeout",
        message: {
          role: "assistant",
          content: [{
            type: "toolCall",
            id: "wait-call-default-1",
            name: "wait_agent",
            arguments: { agent_ids: [FIRST_AGENT_ID] },
          }, {
            type: "toolCall",
            id: "wait-call-default-2",
            name: "wait_agent",
            arguments: { agent_ids: [SECOND_AGENT_ID] },
          }],
        },
      }],
    },
  };
  const third = coordinator.wait(
    controller,
    "wait-call-default-1",
    { agent_ids: [FIRST_AGENT_ID] },
    undefined,
    defaultContext,
  );
  const fourth = coordinator.wait(
    controller,
    "wait-call-default-2",
    { agent_ids: [SECOND_AGENT_ID] },
    undefined,
    defaultContext,
  );
  await Promise.all([third, fourth]);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.timeout_ms, 60_000);
  assert.deepEqual(calls[1]?.agent_ids, [FIRST_AGENT_ID, SECOND_AGENT_ID]);
});

test("wait_agent 越界诊断携带控制器动态等待边界", async () => {
  const limits = { minMs: 20_000, maxMs: 40_000 };
  const calls: unknown[] = [];
  const controller = stubController(async (input) => {
    calls.push(input);
    return { ok: true, data: { agent_ids: [], outcome: "timeout" } };
  }, limits);
  const coordinator = new ParentWaitBatchCoordinator();

  const result = await coordinator.wait(
    controller,
    "wait-call-1",
    { agent_ids: [FIRST_AGENT_ID], timeout_ms: 10_000 },
    undefined,
    batchContext(),
  );

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.error.code, "invalid_argument");
    assert.deepEqual(result.error.details, {
      field: "timeout_ms",
      reason: "out_of_range",
      min: 20_000,
      max: 40_000,
      received: 10_000,
    });
  }
  assert.equal(calls.length, 0);
});

test("wait_agent 批次取消传播 Operation aborted 且不改变目标状态", async () => {
  const { controller, tree } = makeController();
  const firstSpawn = await controller.spawnAgent({ template_id: "demo", name: "first" });
  const secondSpawn = await controller.spawnAgent({ template_id: "demo", name: "second" });
  assert.equal(firstSpawn.ok, true);
  assert.equal(secondSpawn.ok, true);

  for (const agentId of [FIRST_AGENT_ID, SECOND_AGENT_ID]) {
    tree.applyLifecycleEvent(agentId, {
      type: "agent_start",
      expected_generation: generation(tree, agentId),
    });
  }

  const coordinator = new ParentWaitBatchCoordinator();
  const abort = new AbortController();
  const context = batchContext();
  try {
    const first = coordinator.wait(
      controller,
      "wait-call-1",
      { agent_ids: [FIRST_AGENT_ID], timeout_ms: 30_000 },
      abort.signal,
      context,
    );
    const second = coordinator.wait(
      controller,
      "wait-call-2",
      { agent_ids: [SECOND_AGENT_ID], timeout_ms: 30_000 },
      abort.signal,
      context,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort();

    await Promise.all([
      assert.rejects(first, { name: "Error", message: "Operation aborted" }),
      assert.rejects(second, { name: "Error", message: "Operation aborted" }),
    ]);
    for (const agentId of [FIRST_AGENT_ID, SECOND_AGENT_ID]) {
      const status = tree.getStatus(agentId);
      assert.equal(status.ok, true);
      if (status.ok) assert.equal(status.data.state, "working");
    }
  } finally {
    coordinator.clear();
    controller.dispose();
  }
});

test("wait_agent 批次被父输入唤醒时各调用返回自己的目标与唤醒原因", async () => {
  const { controller, tree } = makeController();
  const firstSpawn = await controller.spawnAgent({ template_id: "demo", name: "first" });
  const secondSpawn = await controller.spawnAgent({ template_id: "demo", name: "second" });
  assert.equal(firstSpawn.ok, true);
  assert.equal(secondSpawn.ok, true);

  for (const agentId of [FIRST_AGENT_ID, SECOND_AGENT_ID]) {
    tree.applyLifecycleEvent(agentId, {
      type: "agent_start",
      expected_generation: generation(tree, agentId),
    });
  }

  const coordinator = new ParentWaitBatchCoordinator();
  const context = batchContext();
  try {
    const first = coordinator.wait(
      controller,
      "wait-call-1",
      { agent_ids: [FIRST_AGENT_ID], timeout_ms: 30_000 },
      undefined,
      context,
    );
    const second = coordinator.wait(
      controller,
      "wait-call-2",
      { agent_ids: [SECOND_AGENT_ID], timeout_ms: 30_000 },
      undefined,
      context,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.wakeWaitersForParentInput();

    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true);
    assert.equal(secondResult.ok, true);
    if (firstResult.ok) {
      assert.deepEqual(firstResult.data, {
        agent_ids: [FIRST_AGENT_ID],
        outcome: "woken",
        wake_reason: "parent_input",
      });
      assert.equal("released_by_agent_id" in firstResult.data, false);
    }
    if (secondResult.ok) {
      assert.deepEqual(secondResult.data, {
        agent_ids: [SECOND_AGENT_ID],
        outcome: "woken",
        wake_reason: "parent_input",
      });
      assert.equal("released_by_agent_id" in secondResult.data, false);
    }
  } finally {
    coordinator.clear();
    controller.dispose();
  }
});

test("wait_agent 批次对 persisted raw 和 prepared timeout 使用同一规范值", async () => {
  const { controller, tree } = makeController();
  const firstSpawn = await controller.spawnAgent({ template_id: "demo", name: "first" });
  const secondSpawn = await controller.spawnAgent({ template_id: "demo", name: "second" });
  assert.equal(firstSpawn.ok, true);
  assert.equal(secondSpawn.ok, true);

  for (const agentId of [FIRST_AGENT_ID, SECOND_AGENT_ID]) {
    tree.applyLifecycleEvent(agentId, {
      type: "agent_start",
      expected_generation: generation(tree, agentId),
    });
  }

  const coordinator = new ParentWaitBatchCoordinator();
  const abort = new AbortController();
  const guard = setTimeout(() => abort.abort(), 500);
  const context = batchContext();
  try {
    const first = coordinator.wait(
      controller,
      "wait-call-1",
      { agent_ids: [FIRST_AGENT_ID], timeout_ms: 30_000 },
      abort.signal,
      context,
    );
    const second = coordinator.wait(
      controller,
      "wait-call-2",
      { agent_ids: [SECOND_AGENT_ID], timeout_ms: 30_000 },
      abort.signal,
      context,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(controller.notifySessionEvent(FIRST_AGENT_ID, "reply"), true);

    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.ok, true);
    assert.equal(secondResult.ok, true);
    if (firstResult.ok) {
      assert.equal(firstResult.data.outcome, "reply");
      assert.equal("agent_id" in firstResult.data && firstResult.data.agent_id, FIRST_AGENT_ID);
    }
    if (secondResult.ok) {
      assert.deepEqual(secondResult.data, {
        agent_ids: [SECOND_AGENT_ID],
        outcome: "batch_released",
        released_by_agent_id: FIRST_AGENT_ID,
        released_by_outcome: "reply",
      });
    }
  } finally {
    clearTimeout(guard);
    coordinator.clear();
    controller.dispose();
  }
});

test("父输入唤醒在多目标部分就绪时返回已就绪的真实事件", async () => {
  const { controller, tree } = makeController();
  const firstSpawn = await controller.spawnAgent({ template_id: "demo", name: "first" });
  const secondSpawn = await controller.spawnAgent({ template_id: "demo", name: "second" });
  assert.equal(firstSpawn.ok, true);
  assert.equal(secondSpawn.ok, true);

  for (const agentId of [FIRST_AGENT_ID, SECOND_AGENT_ID]) {
    tree.applyLifecycleEvent(agentId, {
      type: "agent_start",
      expected_generation: generation(tree, agentId),
    });
  }

  try {
    const wait = controller.waitAgents({
      agent_ids: [FIRST_AGENT_ID, SECOND_AGENT_ID],
      timeout_ms: 30_000,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    // 只推进第一个目标：部分就绪必须投影真实事件而不是 woken。
    tree.applyLifecycleEvent(FIRST_AGENT_ID, {
      type: "agent_settled",
      expected_generation: generation(tree, FIRST_AGENT_ID),
    });
    controller.wakeWaitersForParentInput();

    const result = await wait;
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.data.outcome, "idle");
      assert.equal("agent_ids" in result.data, false);
      if (result.data.outcome === "idle") {
        assert.equal(result.data.agent_id, FIRST_AGENT_ID);
        assert.equal(result.data.state, "idle");
        assert.equal(typeof result.data.revision, "number");
      }
    }
    // 唤醒不得改动未就绪目标的快照。
    const second = tree.getStatus(SECOND_AGENT_ID);
    assert.equal(second.ok, true);
    if (second.ok) assert.equal(second.data.state, "working");
  } finally {
    controller.dispose();
  }
});
