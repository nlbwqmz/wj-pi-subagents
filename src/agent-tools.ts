import type { AgentController } from "./agent-controller.ts";
import type { ChildReplyCoordinator } from "./child-reply-coordinator.ts";
import {
  WAIT_AGENT_MAX_TARGETS,
  WAIT_AGENT_UUID_PATTERN_SOURCE,
  parseWaitAgentToolInput,
} from "./wait-agent-arguments.ts";
import {
  DEFAULT_WAIT_LIMITS,
  waitPolicyOf,
  type WaitPolicy,
} from "./wait-limits.ts";
import {
  ParentWaitBatchCoordinator,
  type WaitAgentToolResult,
} from "./parent-wait-batch-coordinator.ts";
import {
  renderAgentToolCall,
  renderAgentToolResult,
  type AgentToolRenderContext,
  type AgentToolRenderLookups,
  type AgentToolRenderTheme,
  type AgentToolResultRenderOptions,
  type AgentToolResultView,
} from "./agent-tool-rendering.ts";
import {
  PUBLIC_ERROR_CODES,
  controlFailure,
  type ControlFailure,
  type ControlResult,
  type PublicErrorCode,
} from "./tree-controller.ts";

/** Pi 扩展 API 的最小结构面；生产类型由宿主包提供，核心包不复制其定义。 */
export interface AgentToolRegistrationApi {
  registerTool: (tool: unknown) => void;
}

/**
 * Pi 1.2.0 的工具语义标注结构面。四个字段全部显式声明，避免 MCP 惯例默认值
 * （destructiveHint / openWorldHint 为 true）误导权限类消费方。
 */
export interface AgentToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

/**
 * Pi 1.2.0 的工具 namespace 结构面。只用于 codemode 分组与 tool_search 文档，
 * 不改变模型看到的工具名（ToolDefinition.name）。
 */
export interface AgentToolNamespace {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description?: string;
  readonly instructions?: string;
}

export type AgentToolControllerProvider = (
  context: unknown,
) => AgentController | Promise<AgentController>;

export const AGENT_TOOL_NAMES = Object.freeze([
  "get_agent_templates",
  "spawn_agent",
  "send_message",
  "wait_agent",
  "interrupt_agent",
  "terminate_agent",
  "get_agent_status",
  "get_agent_tree",
] as const);

/** 子代理向唯一直接父会话上行工作中回复的专用工具；不属于管理工具集合。 */
export const CHILD_REPLY_TOOL_NAME = "normal_reply" as const;
export const CHILD_FINAL_REPORT_TOOL_NAME = "final_report" as const;

/**
 * send_message 成功返回附带的移交提示；文案与父代理准则的
 * “所有权转移硬边界”“禁止处理已交接范围”条款逐字对齐，只唤醒不扩展。
 */
export const SEND_MESSAGE_HANDOFF_NOTICE =
  "If this is a task assignment to the subagent, the task scope has been handed off to that subagent; "
  + "it must comply with the \"do not process handed-off scope\" requirement, and must not perform any direct processing on that scope, "
  + "including but not limited to reading files, searching code, executing commands, analyzing implementations, modifying content, "
  + "running verification, or conducting its own supplementary investigation; "
  + "it must not intervene on the grounds of \"read-only operations\", \"confirming details\", \"reducing risk\", or \"getting it done faster\".";

/**
 * wait_agent 被父代理输入唤醒时附带的移交提示；只在该次结果 outcome 为
 * woken 时出现，不包含父代理消息正文或条数，也不表示目标已完成。
 */
export const WAIT_PARENT_INPUT_WOKEN_NOTICE =
  "Released by an incoming message from the parent agent, not by any target event: "
  + "the agents you are waiting for have not finished. The pending message will be delivered "
  + "after this turn's tool calls finish; do not call wait_agent again in this turn.";

export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

interface JsonSchema {
  readonly type?: string | readonly string[];
  readonly description?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly enum?: readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly pattern?: string;
  readonly anyOf?: readonly JsonSchema[];
}

const uuidSchema: JsonSchema = Object.freeze({
  type: "string",
  minLength: 36,
  maxLength: 36,
  pattern: WAIT_AGENT_UUID_PATTERN_SOURCE,
});

const staticSchemas: Readonly<Record<Exclude<AgentToolName, "wait_agent">, JsonSchema>> = Object.freeze({
  get_agent_templates: Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
  spawn_agent: Object.freeze({
    type: "object",
    properties: Object.freeze({
      template_id: Object.freeze({
        type: "string",
        description: "Call get_agent_templates first and copy its current template_id exactly. It is case-sensitive; do not guess, rewrite, or substitute description.",
        minLength: 1,
        maxLength: 256,
      }),
      name: Object.freeze({ type: "string", minLength: 1, maxLength: 256 }),
    }),
    required: Object.freeze(["template_id", "name"]),
    additionalProperties: false,
  }),
  send_message: Object.freeze({
    type: "object",
    properties: Object.freeze({
      agent_id: uuidSchema,
      message: Object.freeze({ type: "string", minLength: 1, maxLength: 16 * 1024 }),
    }),
    required: Object.freeze(["agent_id", "message"]),
    additionalProperties: false,
  }),
  interrupt_agent: Object.freeze({
    type: "object",
    properties: Object.freeze({ agent_id: uuidSchema }),
    required: Object.freeze(["agent_id"]),
    additionalProperties: false,
  }),
  terminate_agent: Object.freeze({
    type: "object",
    properties: Object.freeze({ agent_id: uuidSchema }),
    required: Object.freeze(["agent_id"]),
    additionalProperties: false,
  }),
  get_agent_status: Object.freeze({
    type: "object",
    properties: Object.freeze({ agent_id: uuidSchema }),
    required: Object.freeze(["agent_id"]),
    additionalProperties: false,
  }),
  get_agent_tree: Object.freeze({
    type: "object",
    properties: Object.freeze({}),
    additionalProperties: false,
  }),
});

/** wait_agent 的参数边界随当前等待策略生成，不用固定常量。 */
function waitAgentParameters(policy: WaitPolicy): JsonSchema {
  return Object.freeze({
    type: "object",
    properties: Object.freeze({
      agent_ids: Object.freeze({
        type: "array",
        description: "Direct child subagent UUIDs to observe. Pass all targets in one call; duplicates are ignored.",
        items: uuidSchema,
        minItems: 1,
        maxItems: WAIT_AGENT_MAX_TARGETS,
      }),
      timeout_ms: Object.freeze({
        type: "integer",
        minimum: policy.minMs,
        maximum: policy.maxMs,
      }),
    }),
    required: Object.freeze(["agent_ids"]),
    additionalProperties: false,
  });
}

/** wait_agent 描述必须展示当前策略的边界与默认值。 */
function waitAgentDescription(policy: WaitPolicy): string {
  const bounds = policy.minMs === policy.maxMs
    ? `timeout_ms must be ${policy.minMs}`
    : `timeout_ms must be an integer between ${policy.minMs} and ${policy.maxMs}`;
  return `${descriptions.wait_agent} When provided, ${bounds}; omitted timeout_ms defaults to ${policy.defaultMs}.`;
}

const descriptions: Readonly<Record<AgentToolName, string>> = Object.freeze({
  get_agent_templates: "List currently discovered and valid subagent templates as a JSON array. Each item includes template_id, optional description, declared business tools, and declared excluded tools. Do not call spawn_agent when the result is [].",
  spawn_agent: "Create a direct child subagent with a valid template_id and complete the startup handshake. Call get_agent_templates first; copy template_id exactly and preserve case. Do not guess, rewrite, or substitute description. Do not call spawn_agent when get_agent_templates returns []. After creation, use send_message to send the first task.",
  send_message: "Send a message or steering to a direct child subagent. accepted: true means only that the receiving accepted this message; it does not mean the model read it, started work, or completed processing. A delivery failure affects only this call and does not change lifecycle state. After receiving accepted: true, the parent agent must treat the task as delivered, must not resend the same task, and must cease any direct work on that scope.",
  wait_agent: "Wait for the next independent reply, final_report, idle, or terminal event from one or more direct child subagents. If a target is already idle, failed, or terminated with no newer event, return its current stable state immediately. The result includes independent lifecycle state and revision, never task results or report text. batch_released is only a tool-call wrapper; timeout ends only this wait. woken with wake_reason parent_input means this wait was released by an incoming message from the parent agent, not by any target event: the targets are still unfinished, and wait_agent must not be called again in that turn.",
  interrupt_agent: "Cooperatively interrupt the active Pi turn of a direct child subagent while preserving its node and context.",
  terminate_agent: "Permanently terminate a direct child subagent and its registered subtree, then confirm resource reclamation. Use only when you are sure the branch will not be reused.",
  get_agent_status: "Read the most recently confirmed safe status snapshot for a direct child subagent.",
  get_agent_tree: "Read the read-only agent tree visible to the current caller.",
});

/** 全部 10 个协议工具：8 个管理工具 + normal_reply / final_report。 */
type ProtocolToolName =
  | AgentToolName
  | typeof CHILD_REPLY_TOOL_NAME
  | typeof CHILD_FINAL_REPORT_TOOL_NAME;

/**
 * 10 个工具共享的 namespace；name 取得简短以免 codemode 分组标题过长，
 * aliases 覆盖包名与常见短名，instructions 简述工具选择顺序。
 */
const SUBAGENT_TOOL_NAMESPACE: AgentToolNamespace = Object.freeze({
  name: "subagent",
  aliases: Object.freeze(["wj-pi-subagents", "subagents"]),
  description: "Multi-level subagent orchestration: spawn direct child subagents, hand off tasks, observe their reports, and inspect or stop them.",
  instructions: "Call get_agent_templates before spawn_agent and copy the returned template_id exactly. After a successful spawn, hand off the task with send_message, then observe it with wait_agent. Use get_agent_status for one agent's latest snapshot and get_agent_tree for the whole visible tree. interrupt_agent stops the active turn without discarding the subagent; terminate_agent releases a subtree that will not be reused.",
});

/**
 * 按 spec 表逐工具声明语义标注：wait_agent 不标只读（成功等待会消费/释放批次）；
 * terminate_agent 幂等（终态不可再变），interrupt_agent 不幂等（可能打断之后的新活动）；
 * spawn_agent 开放世界（模板发现与启动握手依赖外部环境）。
 */
const toolAnnotations: Readonly<Record<ProtocolToolName, AgentToolAnnotations>> = Object.freeze({
  spawn_agent: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }),
  send_message: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  wait_agent: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  interrupt_agent: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  terminate_agent: Object.freeze({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }),
  get_agent_status: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  get_agent_tree: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  get_agent_templates: Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  normal_reply: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  final_report: Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
});

/**
 * 工具失败时附带的规范故障对象；只暴露白名单错误码与稳定元数据。
 */
const agentFaultSchema: JsonSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({
    code: Object.freeze({ type: "string" }),
    message: Object.freeze({ type: "string" }),
    retryable: Object.freeze({ type: "boolean" }),
    details: Object.freeze({
      type: "object",
      properties: Object.freeze({
        provider: Object.freeze({ type: "string" }),
        model: Object.freeze({ type: "string" }),
        extension: Object.freeze({ type: "string" }),
      }),
      additionalProperties: false,
    }),
  }),
  required: Object.freeze(["code", "message", "retryable"]),
  additionalProperties: false,
});

/** 单个子代理的公开快照；字段与 AgentSnapshot 一致。 */
const agentSnapshotSchema: JsonSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({
    agent_id: Object.freeze({ type: "string" }),
    parent_agent_id: Object.freeze({ type: ["string", "null"] }),
    template_id: Object.freeze({ type: "string" }),
    name: Object.freeze({ type: "string" }),
    depth: Object.freeze({ type: "integer" }),
    state: Object.freeze({ type: "string" }),
    revision: Object.freeze({ type: "integer" }),
    created_at: Object.freeze({ type: "string" }),
    working_elapsed_ms: Object.freeze({ type: "number" }),
    context_window_tokens: Object.freeze({ type: "number" }),
    context_usage_percent: Object.freeze({ type: "number" }),
    activity: Object.freeze({
      type: "object",
      properties: Object.freeze({ phase: Object.freeze({ type: "string" }) }),
      required: Object.freeze(["phase"]),
      additionalProperties: false,
    }),
    error: agentFaultSchema,
    termination_result: Object.freeze({ type: "string" }),
    aborted: Object.freeze({ type: "boolean" }),
  }),
  required: Object.freeze([
    "agent_id",
    "parent_agent_id",
    "template_id",
    "name",
    "depth",
    "state",
    "revision",
  ]),
  additionalProperties: false,
});

/** 消息类工具的固定确认结果。 */
const acceptedSchema: JsonSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({ accepted: Object.freeze({ type: "boolean" }) }),
  required: Object.freeze(["accepted"]),
  additionalProperties: false,
});

/**
 * 10 个工具成功结果的 structuredContent 形状；与现有 details 结构逐字段一致，
 * 不新增数据结构。失败结果的 {ok:false,error} 外壳由工具边界统一生成，不属于
 * outputSchema 描述的成功范围。
 */
const outputSchemas: Readonly<Record<ProtocolToolName, JsonSchema>> = Object.freeze({
  get_agent_templates: Object.freeze({
    type: "array",
    items: Object.freeze({
      type: "object",
      properties: Object.freeze({
        template_id: Object.freeze({ type: "string" }),
        description: Object.freeze({ type: "string" }),
        tools: Object.freeze({ type: "array", items: Object.freeze({ type: "string" }) }),
        exclude_tools: Object.freeze({ type: "array", items: Object.freeze({ type: "string" }) }),
        extensions: Object.freeze({ type: "array", items: Object.freeze({ type: "string" }) }),
      }),
      required: Object.freeze(["template_id", "description"]),
      additionalProperties: false,
    }),
  }),
  spawn_agent: Object.freeze({
    type: "object",
    properties: Object.freeze({
      agent_id: Object.freeze({ type: "string" }),
      name: Object.freeze({ type: "string" }),
      template_id: Object.freeze({ type: "string" }),
      depth: Object.freeze({ type: "integer" }),
      state: Object.freeze({ enum: Object.freeze(["idle"]) }),
    }),
    required: Object.freeze(["agent_id", "name", "template_id", "depth", "state"]),
    additionalProperties: false,
  }),
  send_message: acceptedSchema,
  wait_agent: Object.freeze({
    anyOf: Object.freeze([
      Object.freeze({
        type: "object",
        properties: Object.freeze({
          agent_id: Object.freeze({ type: "string" }),
          outcome: Object.freeze({ enum: Object.freeze(["reply", "final_report", "idle", "terminal"]) }),
          state: Object.freeze({ type: "string" }),
          revision: Object.freeze({ type: "integer" }),
          aborted: Object.freeze({ type: "boolean" }),
          error: agentFaultSchema,
        }),
        required: Object.freeze(["agent_id", "outcome", "state", "revision"]),
        additionalProperties: false,
      }),
      Object.freeze({
        type: "object",
        properties: Object.freeze({
          agent_ids: Object.freeze({ type: "array", items: Object.freeze({ type: "string" }) }),
          outcome: Object.freeze({ enum: Object.freeze(["timeout"]) }),
        }),
        required: Object.freeze(["agent_ids", "outcome"]),
        additionalProperties: false,
      }),
      Object.freeze({
        type: "object",
        properties: Object.freeze({
          agent_ids: Object.freeze({ type: "array", items: Object.freeze({ type: "string" }) }),
          outcome: Object.freeze({ enum: Object.freeze(["woken"]) }),
          wake_reason: Object.freeze({ enum: Object.freeze(["parent_input"]) }),
        }),
        required: Object.freeze(["agent_ids", "outcome", "wake_reason"]),
        additionalProperties: false,
      }),
      Object.freeze({
        type: "object",
        properties: Object.freeze({
          agent_ids: Object.freeze({ type: "array", items: Object.freeze({ type: "string" }) }),
          outcome: Object.freeze({ enum: Object.freeze(["batch_released"]) }),
          released_by_agent_id: Object.freeze({ type: "string" }),
          released_by_outcome: Object.freeze({ enum: Object.freeze(["reply", "final_report", "idle", "terminal"]) }),
        }),
        required: Object.freeze(["agent_ids", "outcome", "released_by_agent_id", "released_by_outcome"]),
        additionalProperties: false,
      }),
    ]),
  }),
  interrupt_agent: Object.freeze({
    type: "object",
    properties: Object.freeze({
      agent_id: Object.freeze({ type: "string" }),
      accepted: Object.freeze({ type: "boolean" }),
      changed: Object.freeze({ type: "boolean" }),
      state: Object.freeze({ type: "string" }),
      blocked_reason: Object.freeze({ enum: Object.freeze(["compaction_active"]) }),
      error: agentFaultSchema,
    }),
    required: Object.freeze(["agent_id", "accepted", "changed", "state"]),
    additionalProperties: false,
  }),
  terminate_agent: Object.freeze({
    type: "object",
    properties: Object.freeze({
      agent_id: Object.freeze({ type: "string" }),
      state: Object.freeze({ enum: Object.freeze(["terminated"]) }),
      changed: Object.freeze({ type: "boolean" }),
      forced: Object.freeze({ type: "boolean" }),
      terminated_count: Object.freeze({ type: "integer" }),
    }),
    required: Object.freeze(["agent_id", "state", "changed", "forced", "terminated_count"]),
    additionalProperties: false,
  }),
  get_agent_status: agentSnapshotSchema,
  get_agent_tree: Object.freeze({
    type: "object",
    properties: Object.freeze({
      tree_revision: Object.freeze({ type: "integer" }),
      scope: Object.freeze({
        type: "object",
        properties: Object.freeze({
          kind: Object.freeze({ enum: Object.freeze(["root", "subtree"]) }),
          agent_id: Object.freeze({ type: "string" }),
        }),
        required: Object.freeze(["kind"]),
        additionalProperties: false,
      }),
      nodes: Object.freeze({ type: "array", items: agentSnapshotSchema }),
    }),
    required: Object.freeze(["tree_revision", "scope", "nodes"]),
    additionalProperties: false,
  }),
  normal_reply: acceptedSchema,
  final_report: acceptedSchema,
});

export function buildParentCoordinationSystemPrompt(policy: WaitPolicy): string {
  return [
    "父代理行为准则",
    "> 本段只约束你对直接子代理的管理。若当前会话同时是子代理，向直接父代理报告时另遵守“子代理行为准则”。",
    "",
    "- **硬性要求**",
    "  - **禁止处理已交接范围**：任务委派给子代理后，该范围由子代理全权负责，父代理不得再对该范围进行任何直接处理，包括但不限于读取文件、搜索代码、执行命令、分析实现、修改内容、运行验证或自行补充调查；不得以“只读操作”“确认细节”“降低风险”或“尽快完成”为理由介入。",
    "  - **必须跟踪**：所有派发的子代理必须被持续跟踪至终态（terminal 或被 terminate_agent 主动回收），不得\"派后不管\"。",
    "",
    "- 任务派发前（前置条件）",
    "  - **唯一负责人**：每个任务只指定一个负责人；需要并行时，按互不重叠且可独立验收的范围拆分。",
    "  - **目标与结果优先**：首条任务消息必须明确：",
    "    - **任务目标**：本次要解决的具体问题，或完成的具体改变；",
    "    - **预期结果**：任务结束时必须交回的具体答案、变更或证据，以及最低必要内容。",
    "    - 两者可以用自然语言表达，不要求固定模板，但不得让子代理自行猜测、补充或扩大。",
    "  - **范围与边界**：明确任务对象、代码或文件路径、允许和禁止的操作；超出范围的相关发现只在报告中列出，除非明确授权，不得继续处理。",
    "  - **完成即停止**：定义可观察的完成信号，例如回答指定问题、完成指定改动并通过验证。达到完成信号后立即停止并汇报；完成本任务不等于继续处理所有相关问题，不得因额外优化、补充背景或新发现而自行扩展。",
    "  - **结果不确定时**：无法预先知道具体结论时，说明待回答的问题、所需证据和调查边界，允许结果为“未发现”“无法确认”或“需要父代理决策”。如果目标、结果或完成信号本身无法明确，应先澄清或派有界调查任务，不得直接泛化执行。",
    "  - **下发前自检**：子代理不具备父代理当前会话的上下文信息。下发前必须确认，子代理仅凭任务消息及其中明确引用的材料，即可获得执行任务所需的信息，并能回答“做什么、交回什么、何时停止、哪些不做”；否则先补足任务消息。",
    "",
    "- 任务拆分原则",
    "  - **拆分目的**：可将任务拆分为多个子任务，避免单个子代理任务过重导致耗时过长。",
    "  - **写入冲突红线（绝对禁止）**：对于需要写入的任务（如文件修改、数据库写入、状态变更等），必须避免写入冲突。拆分时需确保各子任务的写入目标无重叠，不得为了将任务拆小而导致写入冲突。",
    "  - **拆分指南**：",
    "    - **优先按功能模块/文件拆分**：拆分为可独立构建、独立测试的模块单元（如\"修改A模块\"与\"修改B模块\"互不依赖），而非按技术层（前端/后端）拆分",
    "    - **独立验证标准**：每个子代理的任务应能在其负责的范围内**局部测试通过**，不要求通过全局集成测试，但必须能独立验证自身功能正确性",
    "    - **依赖处理**：若子任务A依赖子任务B的输出（如接口定义、数据格式），推荐先由一个子代理完成基础定义及接缝后，再进行拆分，或者应将A和B合并为同一子代理执行",
    "    - **若确实存在共享写入目标或强依赖关系**：应合并为同一子代理执行，**不得强行拆分**",
    "  - **冲突识别**：若无法确定是否存在写入冲突，**默认保守处理**——不拆分，由单一子代理执行",
    "  - **拆分示例**：",
    "    - **错误拆分（技术层拆分）**：子代理A负责\"前端页面开发\"，子代理B负责\"后端API开发\"→ 前端依赖后端接口，阻塞测试，**错误拆分**",
    "    - **错误拆分（依赖未解耦）**：子代理A修改src/schema.py定义数据模型，子代理B修改src/service.py使用该模型 → 强依赖，**错误拆分**",
    "    - **正确拆分**：子代理A修改src/module_a/下所有文件（含该模块的前端+后端+测试），子代理B修改src/module_b/下所有文件 → 模块间无依赖，各自可独立验证，**正确拆分**",
    "  - **拆分原则总结: 按\"功能切片\"而非\"技术分层\"拆分，确保每个子任务的产出可局部验收**",
    "",
    "- 任务委派流程（硬边界）",
    "  - **委派方式**：创建子代理后，必须使用 `send_message` 发送首个任务，正文中必须提示使用 `final_report` 汇报结果。",
    "    - 任务发布模板：\"{任务内容}。任务完成后使用 final_report 汇报结果。\"",
    "  - **所有权转移硬边界**：`send_message` 返回 `accepted: true` 后，任务所有权即转移给子代理。自此该范围完全适用上方“禁止处理已交接范围”条款，父代理不得再介入。",
    "  - **后续消息限制**：后续向该子代理发送的消息，仅允许以下类型（发消息时，只需要引号中的内容）",
    "    - 补充信息：\"补充信息：{内容}。任务完成后使用 final_report 汇报结果。\"",
    "    - 提醒消息：\"请回顾任务范围、排除范围、验收标准，继续执行任务，不得自行扩展或偏离范围。\"",
    "    - 范围变更：\"范围变更：{新范围描述}。任务完成后使用 final_report 汇报结果。\"",
    "    - 明确取消：\"取消本次任务，无需汇报。\"，也可使用 `interrupt_agent` 直接中断任务，并遵守下方的 “回收与资源管理” 规则",
    "    - 进度询问：\"使用 normal_reply 汇报当前进度，回复后继续任务。\"",
    "",
    "- 等待与状态监控（阻塞规则）",
    "  - **子代理状态获取**：优先使用 `wait_agent` 等待状态变更，它会自动提示状态更新，无需频繁调用 `get_agent_status`。",
    waitTimeoutGuidance(policy),
    "  - **执行缓慢处理**：子代理执行过慢时，**不得**要求其提前收束并报告。父代理可向子代理发送提醒消息，帮助其回顾任务范围、排除范围和验收标准，引导聚焦核心产出，避免过度深入细节或偏离范围。",
    "  - **超时不代表失败**：`wait_agent` 的 `timeout` 仅表示本次等待结束，不表示任务失败、完成或需要接管。",
    "  - **不得接管任务的场景**：执行较慢、重复超时、状态为 `working`、即使状态为 idle 且无最终报告也不得接管，参见下方<`idle` 状态专门处理>章节。",
    "  - 进度询问：\"使用 normal_reply 汇报下当前进度，回复后继续任务。\"",
    "",
    "- `idle` 状态专门处理",
    "  - **触发条件**：子代理进入 `idle` 状态，但未收到其最终报告（`final_report`）时，必须使用 `send_message` 发送一次状态询问。",
    "  - 询问模板：\"暂未收到你的最终报告。若任务已完成，请勿重复执行，仅使用 final_report 提交结果；若任务尚未完成，请继续执行，完成后使用 final_report 提交结果。\"",
    "  - **注意**：`idle` 仅表示当前没有正在执行的 `turn`，不表示任务已完成。在收到 `final_report` 前，父代理不得将任务判定为已完成，也不得重复委派或接管。",
    "",
    "- `send_message` 错误处理",
    "  - `compaction_active`：Pi 正在压缩且未接纳消息；等待压缩结束后，再使用原工具发送。",
    "  - `reply_too_large`：精简消息内容后重发。",
    "",
    "- 回收与资源管理",
    "  - **主动回收**：子代理已完成当前任务且后续不再需要时，应调用 `terminate_agent` 释放资源",
    "  - `创建失败处理`：若 `spawn_agent` 返回 `max_children_reached` 或 `max_tree_agents_reached`：",
    "    - 应优先清理（`terminate_agent`）已完成当前任务的子代理以释放资源",
    "    - 再重试 `spawn_agent`",
    "    - **严禁**清理正在执行任务的子代理",
    "",
    "- 接管规则（唯一例外）",
    "  - **允许接管的唯一条件**（满足任一即可）：",
    "    - 用户或上游任务明确要求取消或改目标",
    "    - 子代理明确请求接管；已确认不可恢复故障",
    "    - 某些子代理已给出任务核心结论，其他某些子代理的任务不再必要：在这个情况下可以说明情况，文案示例：\“<子代理名称列表> 已经找出当前任务的核心问题，<子代理名称列表> 子代理没必要继续任务。\”，说明情况后，中断并关闭没必要继续执行任务的子代理，",
    "  - **接管操作流程**：",
    "    - 若子代理处于 working 状态，必须先调用 interrupt_agent",
    "    - 只有返回 `interrupting` 后，才可等待 `idle` 或 `terminal`",
    "    - 若后续任务不需要这个子代理，推荐使用 `terminate_agent` 关闭并释放资源",
  ].join("\n");
}

/** 只参数化“等待时间”一条；其余文本与旧常量逐字一致。 */
function waitTimeoutGuidance(policy: WaitPolicy): string {
  if (policy.minMs === policy.maxMs) {
    return `  - **等待时间**：\`wait_agent\` 的 \`timeout_ms\` 是固定等待时间 ${policy.minMs}ms（不允许其他值），省略时默认 ${policy.defaultMs}ms。首次等待建议使用 ${policy.defaultMs}；若超时，须逐步延长等待时间，避免短间隔反复轮询。`;
  }
  return `  - **等待时间**：\`wait_agent\` 的 \`timeout_ms\` 取值范围为 ${policy.minMs}ms..${policy.maxMs}ms，省略时默认 ${policy.defaultMs}ms。首次等待建议使用 ${policy.defaultMs}；若超时，须逐步延长等待时间，避免短间隔反复轮询，但不能超过 ${policy.maxMs}ms。`;
}

export const CHILD_COORDINATION_SYSTEM_PROMPT = [
  "子代理行为准则",
  "> 本协议仅约束你向**直接父代理**的上行报告行为。若当前会话同时管理子代理，对其管理行为需遵守\"父代理行为准则\"。",
  "",
  "- 任务执行（总则）",
  "  - **执行依据**：严格按照父代理给出的任务范围和验收标准执行任务。",
  "",
  "- 向上通信规则",
  "  - `assistant` 文本不构成通知：普通回复中的 `assistant` 文本不会自动通知父代理。需要父代理看到进度、问题或结果时，必须显式调用对应的回传工具。",
  "  - `accepted: true` 的含义：仅表示父端扩展运行时已接受消息提交，不表示父代理已读取、已处理或已理解消息内容。",
  "",
  "- 工具使用规范",
  "  - `normal_reply` （中途进度/问题/阻塞）：",
  "    - 使用条件：父代理在任务消息中**明确要求**进度、问题或阻塞回报时，或遇到需要父代理处理/裁决的阻塞时。",
  "    - 消息内容：应简要说明当前状态、已完成内容、遇到的问题、需要父代理做出的决定。",
  "    - 语义：该工具调用构成发往父代理的中途回复，`不会自动结束`当前工作或生命周期。",
  "  - `final_report` （最终结果）：",
  "    - 使用条件：形成最终结果或正式阻塞报告时调用。",
  "    - 报告内容：应包含父代理任务中要求包含的所有内容。",
  "    - 默认行为：任务完成时默认调用一次 `final_report`，除非父代理在任务消息中明确表示\"无需汇报\"。",
  "    - 语义：该工具调用构成发往父代理的最终报告，不会自动结束当前工作或生命周期。",
  "  - `wait_agent`（等待子代理）：",
  "    - 被父代理消息唤醒：父代理来信会让你正在进行的 `wait_agent` 提前返回，结果为 `outcome: \"woken\"`、`wake_reason: \"parent_input\"`。该结果不表示你等待的子代理已经完成。",
  "    - 收到该结果后：不得在本回合再次调用 `wait_agent`；先让本回合的工具调用结束，父代理的消息会在下一次模型调用前送达。",
  "    - 禁止：把 `woken` 当作子代理的完成结果；在同一个回合内重复等待。",
  "  - 禁止重复调用：",
  "    - 没有新增信息时，不得重复调用回传工具（`normal_reply` 和 `final_report`）。",
  "    - 同一内容不得同时调用 `normal_reply` 和 `final_report`，两者互斥。",
  "",
  "- 回传失败处理",
  "  - `reply_too_large`：",
  "    - 含义：当前消息未被接纳，因内容过大。",
  "    - 处理方式：精简消息内容后使用原工具重发。",
  "    - 禁止：原样重试。",
  "    - 送达判断：成功返回 `accepted: true` 前，不得视为已送达。",
  "",
  "- 提交后限制",
  "  - 完成 `final_report` 后：立即停止工作，等待父代理下一条任务消息；后续普通 `assistant` 回复中禁止重复报告正文，仅可简短说明\"报告已提交\"。",
].join("\n");

const childReplySchema: JsonSchema = Object.freeze({
  type: "object",
  properties: Object.freeze({
    message: Object.freeze({
      type: "string",
      description: "Work-in-progress reply body.",
      minLength: 1,
    }),
  }),
  required: Object.freeze(["message"]),
  additionalProperties: false,
});

const childFinalReportSchema: JsonSchema = childReplySchema;

const childReplyDescription =
  "Call normal_reply only when your direct parent explicitly asks for a progress report or when blocked on an issue that the parent must handle or decide.";

const childFinalReportDescription =
  "Send an explicit report to the direct parent. A successful call only means the parent extension runtime accepted the message submission; it does not mean Pi completed asynchronous delivery, and it does not end the current turn or session. It may be called multiple times.";

/**
 * 工具边界只信任 code 与对应白名单 details；其余字段（伪造 message、敏感附加
 * 字段）始终重新生成。所有失败都经此归一化后再进入结果外壳。
 */
function canonicalToolFailure(error: {
  readonly code: string;
  readonly details?: unknown;
}): ControlFailure {
  const code = (PUBLIC_ERROR_CODES as readonly string[]).includes(error.code)
    ? error.code as PublicErrorCode
    : "internal_error";
  return controlFailure(code, error.details);
}

/** 模型可见的错误文本；与改造前 SubagentToolError.message 逐字一致。 */
function toolFailureText(failure: ControlFailure): string {
  return JSON.stringify({ ok: false, error: failure.error });
}

/**
 * 返回给 Pi 的固定工具结果：details 只包含控制器安全数据；成功时
 * structuredContent 与 details 一致；失败时返回 isError:true 与
 * {ok:false,error} 结构化外壳，不再抛 SubagentToolError。
 */
function toolResult<T>(result: ControlResult<T>, dataOnly = false, notice?: string): unknown {
  if (!result.ok) {
    const failure = canonicalToolFailure(result.error);
    return {
      content: [{ type: "text", text: toolFailureText(failure) }],
      details: failure,
      structuredContent: failure,
      isError: true,
    };
  }
  const payload = dataOnly ? result.data : result;
  const text = notice === undefined ? payload : { ...payload, notice };
  return {
    content: [{ type: "text", text: JSON.stringify(text) }],
    details: result.data,
    structuredContent: result.data,
  };
}

/** 静态文案或按成功结果动态决定的顶层 notice；非成功结果不进入该解析。 */
type AgentToolSuccessNotice = string | ((data: unknown) => string | undefined);

function resolveSuccessNotice(
  notice: AgentToolSuccessNotice | undefined,
  result: ControlResult<unknown>,
): string | undefined {
  if (typeof notice !== "function") return notice;
  // 失败结果在 toolResult 内转换成 isError 外壳，永远不携带 notice。
  return result.ok ? notice(result.data) : undefined;
}

/** 只有父输入唤醒事实（与 timeout 同级）才附加专用提示。 */
function isWokenWaitData(data: unknown): boolean {
  return typeof data === "object" && data !== null
    && (data as Record<string, unknown>).outcome === "woken";
}

async function controllerFor(
  provider: AgentToolControllerProvider,
  context: unknown,
): Promise<ControlResult<AgentController>> {
  const controller = await provider(context);
  if (controller === undefined || controller === null) {
    return controlFailure("agent_unavailable");
  }
  return Object.freeze({ ok: true as const, data: controller });
}

function executeTool(
  name: AgentToolName,
  provider: AgentToolControllerProvider,
  execute: (
    controller: AgentController,
    params: unknown,
    call: {
      readonly toolCallId: string;
      readonly signal: AbortSignal | undefined;
      readonly context: unknown;
    },
  ) => Promise<ControlResult<unknown>>,
  dataOnly = false,
  lookups: AgentToolRenderLookups = {},
  prepareArguments?: (args: unknown) => unknown,
  successNotice?: AgentToolSuccessNotice,
  waitPolicy: WaitPolicy = waitPolicyOf(DEFAULT_WAIT_LIMITS),
): Record<string, unknown> {
  return {
    name,
    label: name,
    description: name === "wait_agent" ? waitAgentDescription(waitPolicy) : descriptions[name],
    parameters: name === "wait_agent" ? waitAgentParameters(waitPolicy) : staticSchemas[name],
    outputSchema: outputSchemas[name],
    annotations: toolAnnotations[name],
    namespace: SUBAGENT_TOOL_NAMESPACE,
    ...(prepareArguments === undefined ? {} : { prepareArguments }),
    executionMode: name === "wait_agent" ? "parallel" : "sequential",
    renderCall: (
      params: unknown,
      theme: AgentToolRenderTheme,
      context: AgentToolRenderContext,
    ) => renderAgentToolCall(name, params, theme, context, lookups),
    renderResult: (
      result: AgentToolResultView,
      options: AgentToolResultRenderOptions,
      theme: AgentToolRenderTheme,
      context: AgentToolRenderContext,
    ) => renderAgentToolResult(name, result, options, theme, context, lookups),
    execute: async (
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      context: unknown,
    ) => {
      const controller = await controllerFor(provider, context);
      if (!controller.ok) return toolResult(controller, dataOnly);
      const result = await execute(controller.data, params, {
        toolCallId,
        signal,
        context,
      });
      return toolResult(result, dataOnly, resolveSuccessNotice(successNotice, result));
    },
  };
}

/**
 * Pi 在 schema 校验前允许 prepareArguments 做兼容转换。这里保留 Pi 对
 * 整数原始值的常见 coercion，再用控制器契约生成稳定的预校验错误；renderer
 * 不需要也不应该根据尚未执行的 raw args 猜测错误类别。
 */
function prepareWaitAgentArguments(
  value: unknown,
  readWaitPolicy: () => WaitPolicy | undefined,
): unknown {
  const parsed = parseWaitAgentToolInput(value, readWaitPolicy());
  if (parsed.ok) return parsed.value;
  // prepareArguments 由 Pi 在 execute 之前调用；错误消息保持稳定 JSON 外壳。
  throw new Error(toolFailureText(controlFailure("invalid_argument", parsed.issue)));
}

export interface AgentToolRegistrationOptions extends AgentToolRenderLookups {
  readonly waitBatchCoordinator?: ParentWaitBatchCoordinator;
  /** 注册期静态策略；lookups.readWaitPolicy 存在时用于预校验的当前值。 */
  readonly waitPolicy?: WaitPolicy;
  readonly readWaitPolicy?: () => WaitPolicy | undefined;
}

/** 注册完整、不可拆分的八工具集合；返回已注册名称供宿主测试和诊断使用。 */
export function registerAgentTools(
  api: AgentToolRegistrationApi,
  provider: AgentToolControllerProvider,
  lookups: AgentToolRegistrationOptions = {},
): readonly AgentToolName[] {
  if (typeof api.registerTool !== "function") throw new TypeError("宿主缺少 registerTool");
  const waitBatchCoordinator = lookups.waitBatchCoordinator ?? new ParentWaitBatchCoordinator();
  const registeredWaitPolicy = lookups.waitPolicy ?? waitPolicyOf(DEFAULT_WAIT_LIMITS);
  const readWaitPolicy = lookups.readWaitPolicy ?? (() => registeredWaitPolicy);
  const tools: readonly Record<string, unknown>[] = [
    executeTool("get_agent_templates", provider, async (controller, params) => {
      if (!isEmptyObject(params)) return controlFailure("invalid_argument");
      return controller.getAgentTemplates();
    }, true, lookups),
    executeTool("spawn_agent", provider, async (controller, params) => controller.spawnAgent(params), false, lookups),
    executeTool("send_message", provider, async (controller, params) => controller.sendMessage(params), false, lookups, undefined, SEND_MESSAGE_HANDOFF_NOTICE),
    executeTool("wait_agent", provider, async (controller, params, call): Promise<WaitAgentToolResult> =>
      waitBatchCoordinator.wait(controller, call.toolCallId, params, call.signal, call.context), false, lookups,
    (value) => prepareWaitAgentArguments(value, readWaitPolicy),
    (data) => isWokenWaitData(data) ? WAIT_PARENT_INPUT_WOKEN_NOTICE : undefined,
    registeredWaitPolicy),
    executeTool("interrupt_agent", provider, async (controller, params) => {
      const agentId = readAgentId(params);
      return controller.interruptAgent(agentId);
    }, false, lookups),
    executeTool("terminate_agent", provider, async (controller, params) => {
      const agentId = readAgentId(params);
      return controller.terminateAgent(agentId);
    }, false, lookups),
    executeTool("get_agent_status", provider, async (controller, params) => {
      const agentId = readAgentId(params);
      return controller.synchronizeAgentStatus(agentId);
    }, false, lookups),
    executeTool("get_agent_tree", provider, async (controller, params) => {
      if (!isEmptyObject(params)) return controlFailure("invalid_argument");
      return Promise.resolve(controller.getAgentTree());
    }, false, lookups),
  ];
  for (const tool of tools) api.registerTool(tool);
  return AGENT_TOOL_NAMES;
}

export type ChildReplyCoordinatorProvider = (
  context: unknown,
) => ChildReplyCoordinator | undefined | Promise<ChildReplyCoordinator | undefined>;

/** 只在 child runtime 注册；工具始终独立于八个管理工具的能力开关。 */
export function registerNormalReplyTool(
  api: AgentToolRegistrationApi,
  provider: ChildReplyCoordinatorProvider,
): void {
  if (typeof api.registerTool !== "function") throw new TypeError("宿主缺少 registerTool");
  api.registerTool({
    name: CHILD_REPLY_TOOL_NAME,
    label: CHILD_REPLY_TOOL_NAME,
    description: childReplyDescription,
    parameters: childReplySchema,
    outputSchema: outputSchemas[CHILD_REPLY_TOOL_NAME],
    annotations: toolAnnotations[CHILD_REPLY_TOOL_NAME],
    namespace: SUBAGENT_TOOL_NAMESPACE,
    executionMode: "sequential",
    renderCall: (
      params: unknown,
      theme: AgentToolRenderTheme,
      context: AgentToolRenderContext,
    ) => renderAgentToolCall(CHILD_REPLY_TOOL_NAME, params, theme, context),
    renderResult: (
      result: AgentToolResultView,
      options: AgentToolResultRenderOptions,
      theme: AgentToolRenderTheme,
      context: AgentToolRenderContext,
    ) => renderAgentToolResult(CHILD_REPLY_TOOL_NAME, result, options, theme, context),
    execute: async (
      _toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      context: unknown,
    ) => {
      const coordinator = await provider(context);
      if (coordinator === undefined) {
        return toolResult(controlFailure("agent_unavailable"));
      }
      return toolResult(await coordinator.normalReply(params, signal));
    },
  });
  api.registerTool({
    name: CHILD_FINAL_REPORT_TOOL_NAME,
    label: CHILD_FINAL_REPORT_TOOL_NAME,
    description: childFinalReportDescription,
    parameters: childFinalReportSchema,
    outputSchema: outputSchemas[CHILD_FINAL_REPORT_TOOL_NAME],
    annotations: toolAnnotations[CHILD_FINAL_REPORT_TOOL_NAME],
    namespace: SUBAGENT_TOOL_NAMESPACE,
    executionMode: "sequential",
    renderCall: (
      params: unknown,
      theme: AgentToolRenderTheme,
      context: AgentToolRenderContext,
    ) => renderAgentToolCall(CHILD_FINAL_REPORT_TOOL_NAME, params, theme, context),
    renderResult: (
      result: AgentToolResultView,
      options: AgentToolResultRenderOptions,
      theme: AgentToolRenderTheme,
      context: AgentToolRenderContext,
    ) => renderAgentToolResult(CHILD_FINAL_REPORT_TOOL_NAME, result, options, theme, context),
    execute: async (
      _toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      context: unknown,
    ) => {
      const coordinator = await provider(context);
      if (coordinator === undefined) return toolResult(controlFailure("agent_unavailable"));
      return toolResult(await coordinator.finalReport(params, signal));
    },
  });
}

function readAgentId(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return (value as Record<string, unknown>).agent_id;
}

function isEmptyObject(value: unknown): value is Readonly<Record<string, never>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}
