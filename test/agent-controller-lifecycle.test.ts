import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentController,
  type AgentSupervisor,
} from "../src/agent-controller.ts";
import {
  CHILD_REPLY_SCHEMA,
  CHILD_REPLY_VERSION,
  type ChildReplyEnvelope,
} from "../src/child-reply-envelope.ts";
import type {
  RpcSupervisorCommandResult,
  RpcSupervisorEvent,
  RpcSupervisorInterruptResult,
  RpcSupervisorStartupResult,
  RpcSupervisorTerminationResult,
} from "../src/rpc-supervisor.ts";
import {
  TreeController,
  ROOT_TREE_ACTOR,
  type ReserveStartingChildInput,
  type AgentLifecycleEvent,
} from "../src/tree-controller.ts";

const AGENT_ID = "550e8400-e29b-41d4-a716-446655440000";

class FakeSupervisor implements AgentSupervisor {
  private readonly listeners = new Set<(event: RpcSupervisorEvent) => void>();
  tree: TreeController | undefined;
  reservation: ReserveStartingChildInput | undefined;
  sendResult: RpcSupervisorCommandResult = { ok: true, accepted: true };
  interruptResult: RpcSupervisorInterruptResult = {
    ok: true,
    accepted: true,
    changed: true,
  };
  terminateResult: RpcSupervisorTerminationResult = {
    ok: true,
    agent_id: AGENT_ID,
    state: "terminated",
    cleanup: "confirmed",
  };

  start(): Promise<RpcSupervisorStartupResult> {
    // 监督器在返回启动成功前先完成 starting 预留并提交真实 startup_ready；
    // 事件观察器只负责后续 wait_agent 投影，不能代替启动事实本身。
    if (this.tree !== undefined && this.reservation !== undefined) {
      const reserved = this.tree.reserveStartingChild(ROOT_TREE_ACTOR, this.reservation);
      assert.equal(reserved.ok, true);
      this.tree.applyLifecycleEvent(AGENT_ID, {
        type: "startup_ready",
        expected_generation: 0,
      });
    }
    return Promise.resolve({ ok: true, agent_id: AGENT_ID, state: "idle" });
  }

  sendMessage(_message: string): Promise<RpcSupervisorCommandResult> {
    return Promise.resolve(this.sendResult);
  }

  interrupt(): Promise<RpcSupervisorInterruptResult> {
    return Promise.resolve(this.interruptResult);
  }

  terminate(): Promise<RpcSupervisorTerminationResult> {
    return Promise.resolve(this.terminateResult);
  }

  onEvent(listener: (event: RpcSupervisorEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  wasForcedTerminationUsed(): boolean {
    return false;
  }

  emitLifecycle(event: AgentLifecycleEvent): void {
    this.tree?.applyLifecycleEvent(AGENT_ID, event);
    for (const listener of this.listeners) listener({ kind: "lifecycle", event });
  }

  emitActivity(phase: "processing" | "tool_calls" | "compacting"): void {
    for (const listener of this.listeners) {
      listener({ kind: "activity", activity: { phase } });
    }
  }

  emitReply(kind: ChildReplyEnvelope["kind"], text = "父端消息"): void {
    const reply = {
      schema: CHILD_REPLY_SCHEMA,
      version: CHILD_REPLY_VERSION,
      kind,
      agent_id: AGENT_ID,
      text,
    } as ChildReplyEnvelope;
    for (const listener of this.listeners) listener({ kind: "reply", reply });
  }
}

function makeController(fake: FakeSupervisor): {
  readonly controller: AgentController;
  readonly tree: TreeController;
} {
  const tree = new TreeController({
    config: {
      maxDepth: 3,
      maxChildrenPerAgent: 4,
      maxAgentsPerTree: 8,
    },
    idFactory: () => AGENT_ID,
  });
  fake.tree = tree;
  const controller = new AgentController({
    tree,
    allowUnvalidatedTemplates: true,
    createSupervisor: (input) => {
      fake.reservation = input.reservation;
      return fake;
    },
    replyNotificationsHandledByInbox: false,
  });
  return { controller, tree };
}

function generation(tree: TreeController): number {
  const result = tree.getLifecycleGeneration(AGENT_ID);
  assert.equal(result.ok, true);
  return result.data;
}

async function waitForEvent(controller: AgentController): Promise<Awaited<ReturnType<AgentController["waitAgents"]>>> {
  return controller.waitAgents({ agent_ids: [AGENT_ID], timeout_ms: 10_000 });
}

test("监督器活动阶段进入公开快照，并在生命周期离开 working 时清除", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "活动测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  fake.emitActivity("processing");
  let status = tree.getStatus(AGENT_ID);
  assert.equal(status.ok, true);
  if (status.ok) assert.deepEqual(status.data.activity, { phase: "processing" });

  fake.emitActivity("tool_calls");
  status = tree.getStatus(AGENT_ID);
  assert.equal(status.ok, true);
  if (status.ok) assert.deepEqual(status.data.activity, { phase: "tool_calls" });

  fake.emitActivity("compacting");
  status = tree.getStatus(AGENT_ID);
  assert.equal(status.ok, true);
  if (status.ok) assert.deepEqual(status.data.activity, { phase: "compacting" });

  fake.emitLifecycle({ type: "agent_settled", expected_generation: generation(tree) });
  await new Promise<void>((resolve) => setImmediate(resolve));
  status = tree.getStatus(AGENT_ID);
  assert.equal(status.ok, true);
  if (status.ok) {
    assert.equal(status.data.state, "idle");
    assert.equal(status.data.activity, undefined);
  }
});

test("send_message 失败只结算本次调用，wait_agent 返回独立消息事件和生命周期快照", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "子代理" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  if (!spawned.ok) return;

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  fake.sendResult = { ok: false, code: "message_delivery_failed" };
  const failed = await controller.sendMessage({ agent_id: AGENT_ID, message: "投递失败" });
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.error.code, "message_delivery_failed");
  const working = tree.getStatus(AGENT_ID);
  assert.equal(working.ok, true);
  if (working.ok) assert.equal(working.data.state, "working");

  fake.sendResult = { ok: false, code: "compaction_active" };
  const compacting = await controller.sendMessage({ agent_id: AGENT_ID, message: "压缩期间发送" });
  assert.deepEqual(compacting, {
    ok: false,
    error: {
      code: "compaction_active",
      message: "Message delivery blocked while compaction is active; retry after compaction finishes",
      retryable: true,
      details: {},
    },
  });
  const stillWorking = tree.getStatus(AGENT_ID);
  assert.equal(stillWorking.ok, true);
  if (stillWorking.ok) assert.equal(stillWorking.data.state, "working");

  fake.sendResult = { ok: true, accepted: true };
  assert.deepEqual(await controller.sendMessage({ agent_id: AGENT_ID, message: "继续会话" }), {
    ok: true,
    data: { accepted: true },
  });

  const replyWait = waitForEvent(controller);
  fake.emitReply("message", "进度");
  const reply = await replyWait;
  assert.equal(reply.ok, true);
  if (reply.ok) {
    assert.equal(reply.data.outcome, "reply");
    assert.equal(reply.data.state, "working");
    assert.equal("task_id" in reply.data, false);
    assert.equal("last_task" in reply.data, false);
    assert.equal("suspended" in reply.data, false);
  }

  const reportWait = waitForEvent(controller);
  fake.emitReply("final_report", "显式报告");
  const report = await reportWait;
  assert.equal(report.ok, true);
  if (report.ok) assert.equal(report.data.outcome, "final_report");
});

test("回合水位丢弃上一回合已观察事件，但保留当前回合新事件", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "回合边界测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  controller.beginParentTurn();
  fake.emitReply("message", "上一回合已提交");

  // 新回合开始时，上一回合已经进入父会话的事件不应再次唤醒 wait_agent。
  controller.beginParentTurn();
  const abort = new AbortController();
  let settled = false;
  const wait = controller.waitAgents(
    { agent_ids: [AGENT_ID], timeout_ms: 10_000 },
    abort.signal,
  ).then((result) => {
    settled = true;
    return result;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  // 当前回合开始后到达的消息，即使 wait_agent 之前没有 waiter，也必须保留。
  fake.emitReply("final_report", "当前回合新报告");
  const currentTurn = await wait;
  assert.equal(currentTurn.ok, true);
  if (currentTurn.ok) assert.equal(currentTurn.data.outcome, "final_report");

  controller.beginParentTurn();
  fake.emitReply("message", "当前回合先到消息");
  const beforeWait = await waitForEvent(controller);
  assert.equal(beforeWait.ok, true);
  if (beforeWait.ok) assert.equal(beforeWait.data.outcome, "reply");
});

test("稳定 idle 和 failed 状态无需等待后续事件", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "稳定状态测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  const idleEventWait = waitForEvent(controller);
  fake.emitLifecycle({ type: "agent_settled", expected_generation: generation(tree) });
  const idleEvent = await idleEventWait;
  assert.equal(idleEvent.ok, true);
  if (idleEvent.ok) assert.equal(idleEvent.data.outcome, "idle");

  const idleSnapshot = await waitForEvent(controller);
  assert.equal(idleSnapshot.ok, true);
  if (idleSnapshot.ok) {
    assert.equal(idleSnapshot.data.outcome, "idle");
    assert.equal(idleSnapshot.data.state, "idle");
  }

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  const terminalEventWait = waitForEvent(controller);
  fake.emitLifecycle({ type: "runtime_failed", expected_generation: generation(tree) });
  const terminalEvent = await terminalEventWait;
  assert.equal(terminalEvent.ok, true);
  if (terminalEvent.ok) {
    assert.equal(terminalEvent.data.outcome, "terminal");
    assert.equal(terminalEvent.data.state, "failed");
  }

  const failedSnapshot = await waitForEvent(controller);
  assert.equal(failedSnapshot.ok, true);
  if (failedSnapshot.ok) {
    assert.equal(failedSnapshot.data.outcome, "terminal");
    assert.equal(failedSnapshot.data.state, "failed");
  }
});

test("wait_agent 主动取消只拒绝当前等待，interrupting 必须等待真实 agent_settled", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "中断测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));

  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(
    controller.waitAgents(
      { agent_ids: [AGENT_ID], timeout_ms: 10_000 },
      alreadyAborted.signal,
    ),
    { name: "Error", message: "Operation aborted" },
  );

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  const abort = new AbortController();
  const wait = controller.waitAgents(
    { agent_ids: [AGENT_ID], timeout_ms: 10_000 },
    abort.signal,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  abort.abort();
  await assert.rejects(wait, {
    name: "Error",
    message: "Operation aborted",
  });
  const stillWorking = tree.getStatus(AGENT_ID);
  assert.equal(stillWorking.ok, true);
  if (stillWorking.ok) assert.equal(stillWorking.data.state, "working");

  const interrupted = await controller.interruptAgent(AGENT_ID);
  assert.equal(interrupted.ok, true);
  if (interrupted.ok) assert.equal(interrupted.data.state, "interrupting");

  const blockedMessage = await controller.sendMessage({ agent_id: AGENT_ID, message: "中断屏障内" });
  assert.equal(blockedMessage.ok, false);
  if (!blockedMessage.ok) assert.equal(blockedMessage.error.code, "message_delivery_failed");

  const settledWait = waitForEvent(controller);
  fake.emitLifecycle({ type: "agent_settled", expected_generation: generation(tree) });
  const settled = await settledWait;
  assert.equal(settled.ok, true);
  if (settled.ok) {
    assert.equal(settled.data.outcome, "idle");
    assert.equal(settled.data.state, "idle");
  }
});

test("压缩阻塞不建立中断屏障，后续重试成功才进入 interrupting", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "压缩中断测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  fake.interruptResult = {
    ok: true,
    accepted: true,
    changed: false,
    blocked_reason: "compaction_active",
  };
  const blocked = await controller.interruptAgent(AGENT_ID);
  assert.deepEqual(blocked, {
    ok: true,
    data: {
      agent_id: AGENT_ID,
      accepted: true,
      changed: false,
      state: "working",
      blocked_reason: "compaction_active",
    },
  });
  const working = controller.getAgentStatus(AGENT_ID);
  assert.equal(working.ok, true);
  if (working.ok) assert.equal(working.data.state, "working");

  fake.interruptResult = { ok: true, accepted: true, changed: true };
  const interrupted = await controller.interruptAgent(AGENT_ID);
  assert.equal(interrupted.ok, true);
  if (interrupted.ok) {
    assert.equal(interrupted.data.changed, true);
    assert.equal(interrupted.data.state, "interrupting");
    assert.equal(interrupted.data.blocked_reason, undefined);
  }
});

test("父端接纳事件可以在 settled 后登记，terminate 建立不可逆屏障并产生 terminal", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "终止测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  const idleWait = waitForEvent(controller);
  fake.emitLifecycle({ type: "agent_settled", expected_generation: generation(tree) });
  const idle = await idleWait;
  assert.equal(idle.ok, true);
  if (idle.ok) assert.equal(idle.data.outcome, "idle");
  assert.equal(controller.notifySessionEvent(AGENT_ID, "reply"), false);
  assert.equal(controller.recordDispatchedSessionEvent(AGENT_ID, "reply"), true);
  const acceptedAfterSettled = await waitForEvent(controller);
  assert.equal(acceptedAfterSettled.ok, true);
  if (acceptedAfterSettled.ok) {
    assert.equal(acceptedAfterSettled.data.outcome, "reply");
    assert.equal(acceptedAfterSettled.data.state, "idle");
  }

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  const terminalWait = waitForEvent(controller);
  const terminated = await controller.terminateAgent(AGENT_ID);
  assert.equal(terminated.ok, true);
  if (terminated.ok) {
    assert.equal(terminated.data.state, "terminated");
    assert.equal(terminated.data.changed, true);
  }
  const terminal = await terminalWait;
  assert.equal(terminal.ok, true);
  if (terminal.ok) {
    assert.equal(terminal.data.outcome, "terminal");
    assert.equal(terminal.data.state, "terminated");
  }
  const terminalSnapshot = await waitForEvent(controller);
  assert.equal(terminalSnapshot.ok, true);
  if (terminalSnapshot.ok) {
    assert.equal(terminalSnapshot.data.outcome, "terminal");
    assert.equal(terminalSnapshot.data.state, "terminated");
  }
  const after = await controller.sendMessage({ agent_id: AGENT_ID, message: "终止后" });
  assert.equal(after.ok, false);
  if (!after.ok) assert.equal(after.error.code, "agent_unavailable");
});

test("send_message 接纳后写入接收者父消息活动，未接纳不产生条目", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "子代理" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });

  // 未接纳：投递失败不写入父消息条目，也不伪造接收者活动。
  fake.sendResult = { ok: false, code: "message_delivery_failed" };
  const rejected = await controller.sendMessage({ agent_id: AGENT_ID, message: "未接纳正文" });
  assert.equal(rejected.ok, false);
  assert.deepEqual(controller.getActivityReplay(AGENT_ID), []);

  // 接纳：写入统一 Parent message 条目，不改变生命周期状态。
  fake.sendResult = { ok: true, accepted: true };
  const accepted = await controller.sendMessage({ agent_id: AGENT_ID, message: "接纳正文" });
  assert.equal(accepted.ok, true);
  if (accepted.ok) assert.equal(accepted.data.accepted, true);
  const replay = controller.getActivityReplay(AGENT_ID);
  assert.equal(replay.length, 1);
  const body = replay[0]?.body;
  assert.equal(body?.type, "parent_message");
  if (body?.type === "parent_message") {
    assert.deepEqual(body.content, [{ type: "text", text: "接纳正文" }]);
  }
  const working = tree.getStatus(AGENT_ID);
  assert.equal(working.ok, true);
  if (working.ok) assert.equal(working.data.state, "working");

  // 完全相同正文不去重：逐条独立条目。
  await controller.sendMessage({ agent_id: AGENT_ID, message: "接纳正文" });
  const repeated = controller.getActivityReplay(AGENT_ID);
  assert.equal(repeated.length, 2);
  assert.notEqual(repeated[0]?.entry_id, repeated[1]?.entry_id);
});

test("父输入唤醒活跃 wait_agent 返回 woken 事实，不登记会话事件", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "唤醒测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });

  const wait = controller.waitAgents({ agent_ids: [AGENT_ID], timeout_ms: 10_000 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.wakeWaitersForParentInput();
  const woken = await wait;
  assert.deepEqual(woken, {
    ok: true,
    data: {
      agent_ids: [AGENT_ID],
      outcome: "woken",
      wake_reason: "parent_input",
    },
  });

  // 唤醒不改变目标状态；后续真实事件仍按原语义唤醒。
  const working = tree.getStatus(AGENT_ID);
  assert.equal(working.ok, true);
  if (working.ok) assert.equal(working.data.state, "working");
  assert.equal(controller.notifySessionEvent(AGENT_ID, "reply"), true);
  const afterWake = await waitForEvent(controller);
  assert.equal(afterWake.ok, true);
  if (afterWake.ok) assert.equal(afterWake.data.outcome, "reply");
});

test("无活跃 waiter 时父输入唤醒是纯 no-op", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "空唤醒测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });

  controller.wakeWaitersForParentInput();

  // 不得留下任何待决事实：后续 wait 仍要等待真实事件。
  const wait = waitForEvent(controller);
  let settled = false;
  void wait.then(() => { settled = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  fake.emitReply("message", "真实事件");
  const result = await wait;
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.data.outcome, "reply");
});

test("父输入唤醒投影树查询失败而不是 woken", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "唤醒失败测试" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });

  const wait = controller.waitAgents({ agent_ids: [AGENT_ID], timeout_ms: 10_000 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  // 直接推进树并清空终止记录：waiter 仍待决而后续树查询必然失败。
  tree.applyLifecycleEvent(AGENT_ID, {
    type: "terminate_accepted",
    expected_generation: generation(tree),
  });
  tree.applyLifecycleEvent(AGENT_ID, {
    type: "resources_confirmed",
    expected_generation: generation(tree),
  });
  const terminated = tree.getStatus(AGENT_ID);
  assert.equal(terminated.ok, true);
  if (terminated.ok) assert.equal(terminated.data.state, "terminated");
  assert.equal(tree.clearTerminatedRecords(), true);

  // 控制器层没有 notice 概念："不附加 woken 提示"等价于结果必须是树查询失败本身。
  controller.wakeWaitersForParentInput();
  const result = await wait;
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.error.code, "agent_not_found");
  assert.equal("outcome" in result, false);
  assert.equal("data" in result, false);
});

test("父输入唤醒优先返回已就绪的真实事件", async () => {
  const fake = new FakeSupervisor();
  const { controller, tree } = makeController(fake);
  const spawned = await controller.spawnAgent({ template_id: "demo", name: "真实事件优先" });
  assert.equal(spawned.ok, true, JSON.stringify(spawned));
  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });

  const idleWait = controller.waitAgents({ agent_ids: [AGENT_ID], timeout_ms: 10_000 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  // 直接推进树快照：waiter 仍待决而真实结果已就绪，同步唤醒必须先投影真实事件。
  tree.applyLifecycleEvent(AGENT_ID, {
    type: "agent_settled",
    expected_generation: generation(tree),
  });
  controller.wakeWaitersForParentInput();
  const idle = await idleWait;
  assert.equal(idle.ok, true);
  if (idle.ok) {
    assert.equal(idle.data.outcome, "idle");
    assert.equal(idle.data.state, "idle");
    assert.equal("agent_ids" in idle.data, false);
  }

  fake.emitLifecycle({ type: "agent_start", expected_generation: generation(tree) });
  const terminalWait = controller.waitAgents({ agent_ids: [AGENT_ID], timeout_ms: 10_000 });
  await new Promise<void>((resolve) => setImmediate(resolve));
  tree.applyLifecycleEvent(AGENT_ID, {
    type: "runtime_failed",
    expected_generation: generation(tree),
  });
  controller.wakeWaitersForParentInput();
  const terminal = await terminalWait;
  assert.equal(terminal.ok, true);
  if (terminal.ok) {
    assert.equal(terminal.data.outcome, "terminal");
    assert.equal(terminal.data.state, "failed");
  }
});
