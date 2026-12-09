/**
 * wait_agent 等待上下限的纯值模型。
 *
 * 本模块是叶子依赖：只保存数字与判定，不读取配置、不接触运行时上下文，
 * 供配置解析、控制器、参数校验和渲染层共享，避免形成环。
 */

/** 等待上下限可配置的硬边界；超出后配置层直接判为非法。 */
export const WAIT_LIMITS_ENVELOPE = { min: 10_000, max: 1_800_000 } as const;

export interface WaitLimits {
  readonly minMs: number;
  readonly maxMs: number;
}

export interface WaitPolicy extends WaitLimits {
  readonly defaultMs: number;
}

/** 未配置时的内置上下限；兼容旧版 10000..600000 与 60000 默认值语义。 */
export const DEFAULT_WAIT_LIMITS: WaitLimits = Object.freeze({
  minMs: 10_000,
  maxMs: 600_000,
});

/** 默认等待时长由上下限推导：取中点并向上取整。 */
export function defaultWaitTimeoutMs(limits: WaitLimits): number {
  return Math.ceil((limits.minMs + limits.maxMs) / 2);
}

/** 等待策略的两种扁平入参：RuntimeConfig 或纯 WaitLimits（如内置默认值）。 */
export type WaitPolicySource =
  | { readonly waitTimeoutMinMs: number; readonly waitTimeoutMaxMs: number }
  | WaitLimits;

/**
 * 由扁平配置生成等待策略。入参只要求两个数值字段，
 * 不依赖 RuntimeConfig 类型，避免配置模块与叶子模块互相引用。
 */
export function waitPolicyOf(config: WaitPolicySource): WaitPolicy {
  const minMs = "minMs" in config ? config.minMs : config.waitTimeoutMinMs;
  const maxMs = "maxMs" in config ? config.maxMs : config.waitTimeoutMaxMs;
  const limits: WaitLimits = Object.freeze({ minMs, maxMs });
  return Object.freeze({ ...limits, defaultMs: defaultWaitTimeoutMs(limits) });
}

export function sameWaitLimits(left: WaitLimits, right: WaitLimits): boolean {
  return left.minMs === right.minMs && left.maxMs === right.maxMs;
}

export function sameWaitPolicy(left: WaitPolicy, right: WaitPolicy): boolean {
  return left.minMs === right.minMs
    && left.maxMs === right.maxMs
    && left.defaultMs === right.defaultMs;
}

/** 上下限必须是硬边界内的安全整数，且最小不大于最大（允许相等表示固定值）。 */
export function isValidWaitLimits(value: unknown): value is WaitLimits {
  const pair = readLimits(value);
  return pair !== undefined;
}

/** 显式 timeout_ms 必须是上下限区间内的安全整数；省略 limits 时使用内置边界。 */
export function isValidWaitTimeout(
  value: unknown,
  limits: WaitLimits = DEFAULT_WAIT_LIMITS,
): value is number {
  const pair = readLimits(limits);
  if (pair === undefined) return false;
  return Number.isSafeInteger(value)
    && (value as number) >= pair.minMs
    && (value as number) <= pair.maxMs;
}

function readLimits(value: unknown): WaitLimits | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  let minMs: unknown;
  let maxMs: unknown;
  try {
    const record = value as { readonly minMs?: unknown; readonly maxMs?: unknown };
    minMs = record.minMs;
    maxMs = record.maxMs;
  } catch {
    return undefined;
  }
  if (!isEnvelopeInteger(minMs) || !isEnvelopeInteger(maxMs)) return undefined;
  if ((minMs as number) > (maxMs as number)) return undefined;
  return Object.freeze({ minMs: minMs as number, maxMs: maxMs as number });
}

function isEnvelopeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && (value as number) >= WAIT_LIMITS_ENVELOPE.min
    && (value as number) <= WAIT_LIMITS_ENVELOPE.max;
}
