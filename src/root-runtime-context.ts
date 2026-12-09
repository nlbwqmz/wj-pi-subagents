import { readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { resolvePiAgentDir } from "./pi-agent-dir.ts";
import { DEFAULT_WAIT_LIMITS, WAIT_LIMITS_ENVELOPE } from "./wait-limits.ts";

/** 根会话启动时固定的数量配置字段。 */
export const RUNTIME_CONFIG_FIELDS = [
  "maxDepth",
  "maxChildrenPerAgent",
  "maxAgentsPerTree",
  "waitTimeoutMinMs",
  "waitTimeoutMaxMs",
] as const;

export type RuntimeConfigField = (typeof RUNTIME_CONFIG_FIELDS)[number];

export interface RuntimeConfig {
  readonly maxDepth: number;
  readonly maxChildrenPerAgent: number;
  readonly maxAgentsPerTree: number;
  readonly waitTimeoutMinMs: number;
  readonly waitTimeoutMaxMs: number;
}

export const DEFAULT_RUNTIME_CONFIG: RuntimeConfig = Object.freeze({
  maxDepth: 2,
  maxChildrenPerAgent: 4,
  maxAgentsPerTree: 16,
  waitTimeoutMinMs: DEFAULT_WAIT_LIMITS.minMs,
  waitTimeoutMaxMs: DEFAULT_WAIT_LIMITS.maxMs,
});

export interface RuntimeConfigLimit {
  readonly min: number;
  readonly max: number;
}

export const RUNTIME_CONFIG_LIMITS: Readonly<Record<RuntimeConfigField, RuntimeConfigLimit>> = Object.freeze({
  maxDepth: Object.freeze({ min: 1, max: 8 }),
  maxChildrenPerAgent: Object.freeze({ min: 1, max: 16 }),
  maxAgentsPerTree: Object.freeze({ min: 1, max: 64 }),
  waitTimeoutMinMs: Object.freeze({ min: WAIT_LIMITS_ENVELOPE.min, max: WAIT_LIMITS_ENVELOPE.max }),
  waitTimeoutMaxMs: Object.freeze({ min: WAIT_LIMITS_ENVELOPE.min, max: WAIT_LIMITS_ENVELOPE.max }),
});

export const RUNTIME_INTERNAL_ENV_KEYS = Object.freeze({
  rootId: "WJ_PI_SUBAGENTS_ROOT_ID",
  parentAgentId: "WJ_PI_SUBAGENTS_PARENT_AGENT_ID",
  agentId: "WJ_PI_SUBAGENTS_AGENT_ID",
  depth: "WJ_PI_SUBAGENTS_DEPTH",
  maxDepth: "WJ_PI_SUBAGENTS_MAX_DEPTH",
  maxChildrenPerAgent: "WJ_PI_SUBAGENTS_MAX_CHILDREN_PER_AGENT",
  maxAgentsPerTree: "WJ_PI_SUBAGENTS_MAX_AGENTS_PER_TREE",
  waitTimeoutMinMs: "WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MIN_MS",
  waitTimeoutMaxMs: "WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MAX_MS",
  managementEnabled: "WJ_PI_SUBAGENTS_MANAGEMENT_ENABLED",
  templateId: "WJ_PI_SUBAGENTS_TEMPLATE_ID",
  name: "WJ_PI_SUBAGENTS_AGENT_NAME",
  protocolVersion: "WJ_PI_SUBAGENTS_PROTOCOL_VERSION",
});

/**
 * 已退役的内部环境键：不再写入子环境，但必须从根环境快照与派生子进程
 * 启动环境中剥离，避免父进程残留的旧变量被当成普通环境变量传入。
 */
export const RETIRED_RUNTIME_ENV_KEYS = Object.freeze([
  "WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MS",
] as const);

/** 每一跳本地监督连接独有，捕获根环境或创建下一代时必须剥离。 */
export const RUNTIME_EPHEMERAL_ENV_KEYS = Object.freeze({
  supervisorEndpoint: "WJ_PI_SUBAGENTS_SUPERVISOR_ENDPOINT",
  localSupervisorCredential: "WJ_PI_SUBAGENTS_LOCAL_SUPERVISOR_CREDENTIAL",
  supervisorCredential: "WJ_PI_SUBAGENTS_SUPERVISOR_CREDENTIAL",
});

type RuntimeMetadataField = keyof typeof RUNTIME_INTERNAL_ENV_KEYS;
const RUNTIME_METADATA_FIELDS = Object.freeze(
  Object.keys(RUNTIME_INTERNAL_ENV_KEYS) as RuntimeMetadataField[],
);

export type RuntimeConfigSource =
  | "root_argument"
  | "project"
  | "user"
  | "builtin_default"
  | "builtin_default_after_invalid_layer";

export type RuntimeConfigDiagnosticReason =
  | "file_unreadable"
  | "invalid_json"
  | "invalid_shape"
  | "invalid_value"
  | "unknown_field"
  | "inconsistent_bounds";

/** 配置诊断只保存逻辑来源和安全摘要，不保存路径、正文或底层异常。 */
export interface RuntimeConfigDiagnostic {
  readonly code: "runtime_config_diagnostic";
  readonly source: "project" | "user";
  readonly field: string;
  readonly reason: RuntimeConfigDiagnosticReason;
  readonly adoptedValue: number | "ignored";
}

export interface RuntimeConfigResolution {
  readonly config: RuntimeConfig;
  readonly sources: Readonly<Record<RuntimeConfigField, RuntimeConfigSource>>;
  readonly diagnostics: readonly RuntimeConfigDiagnostic[];
}

export type EnvironmentInput =
  | NodeJS.ProcessEnv
  | Readonly<Record<string, string | number | undefined>>
  | undefined;

/** 只在测试或宿主适配时替换读取实现；配置路径始终由本模块固定计算。 */
export interface RuntimeConfigFileReader {
  readonly readFile: (path: string) => Uint8Array;
}

/** 仅根控制器可提供的树级运行元数据。 */
export interface RootRuntimeControllerMetadata {
  readonly rootId?: string;
  readonly protocolVersion?: string;
}

/** 仅控制器在创建一个节点时填写的节点身份。 */
export interface ChildRuntimeIdentity {
  readonly parentAgentId: string | null;
  readonly agentId: string;
  readonly depth: number;
  readonly managementEnabled?: boolean;
  readonly templateId?: string;
  readonly name?: string;
}

export interface ChildRuntimeMetadata extends ChildRuntimeIdentity {
  readonly rootId?: string;
  readonly maxDepth: number;
  readonly maxChildrenPerAgent: number;
  readonly maxAgentsPerTree: number;
  readonly waitTimeoutMinMs: number;
  readonly waitTimeoutMaxMs: number;
  readonly managementEnabled: boolean;
  readonly protocolVersion?: string;
}

export interface ChildRuntimeContext {
  readonly cwd: string;
  readonly projectTrust: boolean;
  readonly environment: Readonly<Record<string, string>>;
  readonly config: RuntimeConfig;
  readonly metadata: Readonly<ChildRuntimeMetadata>;
  readonly resolvePath: (path: string) => string;
  readonly createChildRuntimeContext: (identity: ChildRuntimeIdentity) => ChildRuntimeContext;
}

export interface RootRuntimeContext {
  readonly cwd: string;
  readonly projectTrust: boolean;
  readonly environment: Readonly<Record<string, string>>;
  readonly config: RuntimeConfig;
  readonly configSources: Readonly<Record<RuntimeConfigField, RuntimeConfigSource>>;
  readonly diagnostics: readonly RuntimeConfigDiagnostic[];
  readonly resolvePath: (path: string) => string;
  readonly createChildRuntimeContext: (identity: ChildRuntimeIdentity) => ChildRuntimeContext;
  readonly notifyDiagnostics: (context: RuntimeUiContext | null | undefined) => boolean;
  readonly toJSON: () => Record<string, unknown>;
}

export interface RootRuntimeContextOptions {
  readonly cwd?: string;
  readonly projectTrust?: boolean;
  readonly environment?: EnvironmentInput;
  /** 显式根启动参数；存在的字段会严格校验。 */
  readonly rootArguments?: unknown;
  readonly controllerMetadata?: RootRuntimeControllerMetadata;
  readonly uiContext?: RuntimeUiContext | null;
}

export interface RuntimeUiContext {
  readonly hasUI?: unknown;
  readonly ui?: { readonly notify?: unknown };
}

export class InvalidRootRuntimeConfigError extends Error {
  readonly code = "invalid_root_runtime_config" as const;
  readonly field: string;

  constructor(field: string, reason: string) {
    super(`根启动参数 ${safeFieldName(field)} 无效：${reason}`);
    this.name = "InvalidRootRuntimeConfigError";
    this.field = field;
  }
}

function safeFieldName(field: string): string {
  if (/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(field)) return field;
  return "<unknown>";
}

function own(object: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function freezeRecord<T extends object>(record: T): Readonly<T> {
  return Object.freeze(record);
}

function snapshotEnvironment(input: EnvironmentInput): Readonly<Record<string, string>> {
  const source = input ?? process.env;
  const snapshot: Record<string, string> = {};
  try {
    for (const [key, value] of Object.entries(source)) {
      if (isEphemeralEnvironmentKey(key)) continue;
      if (isRetiredEnvironmentKey(key)) continue;
      if (value !== undefined) {
        Object.defineProperty(snapshot, key, {
          configurable: true,
          enumerable: true,
          value: String(value),
          writable: true,
        });
      }
    }
  } catch {
    // 不把环境对象或底层异常带出根上下文边界。
    throw new Error("根环境快照不可用");
  }
  return freezeRecord(snapshot);
}

function safePath(base: string, target: string): string {
  return isAbsolute(target) ? resolve(target) : resolve(base, target);
}

function safeDiagnosticField(field: string): string {
  return safeFieldName(field);
}

function snapshotControllerMetadata(
  metadata: RootRuntimeControllerMetadata | undefined,
): Readonly<RootRuntimeControllerMetadata> {
  if (metadata === undefined) return freezeRecord({});
  const snapshot: RootRuntimeControllerMetadata = {
    ...(metadata.rootId === undefined ? {} : { rootId: metadata.rootId }),
    ...(metadata.protocolVersion === undefined ? {} : { protocolVersion: metadata.protocolVersion }),
  };
  return freezeRecord(snapshot);
}

function appendInternalEnvironmentMetadata(
  target: Record<string, string>,
  metadata: ChildRuntimeMetadata,
): void {
  const internalKeys = [
    ...Object.values(RUNTIME_INTERNAL_ENV_KEYS),
    ...Object.values(RUNTIME_EPHEMERAL_ENV_KEYS),
    ...RETIRED_RUNTIME_ENV_KEYS,
  ];
  for (const existingKey of Object.keys(target)) {
    if (internalKeys.some((key) => environmentKeyMatches(existingKey, key))) {
      delete target[existingKey];
    }
  }
  for (const field of RUNTIME_METADATA_FIELDS) {
    const value = metadata[field];
    if (value === undefined) continue;
    const key = RUNTIME_INTERNAL_ENV_KEYS[field];
    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: true,
      value: field === "parentAgentId" && value === null ? "" : String(value),
      writable: true,
    });
  }
}

function environmentKeyMatches(key: string, candidate: string): boolean {
  return process.platform === "win32"
    ? candidate.toLowerCase() === key.toLowerCase()
    : candidate === key;
}

function isEphemeralEnvironmentKey(key: string): boolean {
  return Object.values(RUNTIME_EPHEMERAL_ENV_KEYS).some((candidate) => environmentKeyMatches(key, candidate));
}

function isRetiredEnvironmentKey(key: string): boolean {
  return RETIRED_RUNTIME_ENV_KEYS.some((candidate) => environmentKeyMatches(key, candidate));
}

function isRuntimeConfigField(value: string): value is RuntimeConfigField {
  return (RUNTIME_CONFIG_FIELDS as readonly string[]).includes(value);
}

function isValidRuntimeConfigValue(field: RuntimeConfigField, value: unknown): value is number {
  const limits = RUNTIME_CONFIG_LIMITS[field];
  return typeof value === "number" && Number.isInteger(value) && value >= limits.min && value <= limits.max;
}

function invalidRootReason(field: RuntimeConfigField): string {
  const limits = RUNTIME_CONFIG_LIMITS[field];
  return `必须是 ${limits.min}..${limits.max} 的整数`;
}

interface ConfigLayer {
  readonly kind: "absent" | "valid" | "invalid";
  readonly values?: Readonly<Record<string, unknown>>;
  readonly reason?: Exclude<RuntimeConfigDiagnosticReason, "unknown_field" | "invalid_value">;
  readonly unknownFields: readonly string[];
}

function invalidLayer(
  reason: Exclude<RuntimeConfigDiagnosticReason, "unknown_field" | "invalid_value">,
): ConfigLayer {
  return { kind: "invalid", reason, unknownFields: [] };
}

function absentLayer(): ConfigLayer {
  return { kind: "absent", unknownFields: [] };
}

function parseConfigObject(value: unknown): ConfigLayer {
  if (value === undefined) return absentLayer();
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalidLayer("invalid_shape");
  }

  const object = value as Record<string, unknown>;
  let keys: string[];
  try {
    keys = Object.keys(object);
  } catch {
    return invalidLayer("invalid_shape");
  }
  const unknownFields = keys.filter((key) => !isRuntimeConfigField(key));
  return {
    kind: "valid",
    values: object,
    unknownFields,
  };
}

function decodeUtf8(value: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    throw new Error("无效 UTF-8");
  }
}

function readConfigLayer(
  filePath: string,
  fileReader: RuntimeConfigFileReader | undefined,
): ConfigLayer {
  // 内置读取保留原始字节，随后以 fatal UTF-8 解码，避免替换字符掩盖编码错误。
  const reader = fileReader?.readFile ?? ((path: string) => readFileSync(path));
  let raw: Uint8Array;
  try {
    raw = reader(filePath);
  } catch (error) {
    let code: unknown;
    try {
      code = typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    } catch {
      code = undefined;
    }
    if (code === "ENOENT") return absentLayer();
    return invalidLayer("file_unreadable");
  }

  let text: string;
  try {
    text = decodeUtf8(raw);
  } catch {
    return invalidLayer("invalid_json");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return invalidLayer("invalid_json");
  }
  return parseConfigObject(parsed);
}

function validateExplicitRootArguments(
  options: RootRuntimeContextOptions,
): Readonly<Record<string, unknown>> | undefined {
  if (!own(options, "rootArguments")) return undefined;
  const value = options.rootArguments;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidRootRuntimeConfigError("config", "必须是对象");
  }

  const object = value as Record<string, unknown>;
  for (const field of RUNTIME_CONFIG_FIELDS) {
    if (!own(object, field)) continue;
    const candidate = object[field];
    if (!isValidRuntimeConfigValue(field, candidate)) {
      throw new InvalidRootRuntimeConfigError(field, invalidRootReason(field));
    }
  }
  return object;
}

function diagnosticForInvalidLayer(
  source: "project" | "user",
  layer: ConfigLayer,
  field: RuntimeConfigField,
): RuntimeConfigDiagnostic {
  return Object.freeze({
    code: "runtime_config_diagnostic",
    source,
    field,
    reason: layer.reason ?? "invalid_shape",
    adoptedValue: DEFAULT_RUNTIME_CONFIG[field],
  });
}

function diagnosticForInvalidValue(
  source: "project" | "user",
  field: RuntimeConfigField,
): RuntimeConfigDiagnostic {
  return Object.freeze({
    code: "runtime_config_diagnostic",
    source,
    field,
    reason: "invalid_value",
    adoptedValue: DEFAULT_RUNTIME_CONFIG[field],
  });
}

function diagnosticForUnknownField(source: "project" | "user", field: string): RuntimeConfigDiagnostic {
  return Object.freeze({
    code: "runtime_config_diagnostic",
    source,
    field: safeDiagnosticField(field),
    reason: "unknown_field",
    adoptedValue: "ignored",
  });
}

function diagnosticForInconsistentBounds(
  source: "project" | "user",
  field: RuntimeConfigField,
): RuntimeConfigDiagnostic {
  return Object.freeze({
    code: "runtime_config_diagnostic",
    source,
    field,
    reason: "inconsistent_bounds",
    adoptedValue: DEFAULT_RUNTIME_CONFIG[field],
  });
}

interface CapturedRuntimeConfigInputs {
  readonly cwd: string;
  readonly projectTrust: boolean;
  readonly explicit: Readonly<Record<string, unknown>> | undefined;
  /** 用户级固定位置；与根环境快照同源捕获一次，之后不再读取环境。 */
  readonly userAgentDirectory: string;
}

function captureRuntimeConfigInputs(options: RootRuntimeContextOptions): CapturedRuntimeConfigInputs {
  const explicit = validateExplicitRootArguments(options);
  return Object.freeze({
    cwd: resolve(options.cwd ?? process.cwd()),
    projectTrust: options.projectTrust === true,
    explicit,
    userAgentDirectory: resolvePiAgentDir(options.environment),
  });
}

/**
 * 按字段解析根配额。配置层一旦在某字段上出错，直接使用该字段默认值，
 * 不回退到更低优先级；其余字段仍可独立继续解析。
 */
function resolveRuntimeConfigInternal(
  inputs: CapturedRuntimeConfigInputs,
  fileReader: RuntimeConfigFileReader | undefined,
): RuntimeConfigResolution {
  const { cwd, explicit, projectTrust, userAgentDirectory } = inputs;
  const projectPath = join(cwd, ".pi", "wj-pi-subagents.json");
  const userPath = join(userAgentDirectory, "wj-pi-subagents.json");
  const needsFileConfig = RUNTIME_CONFIG_FIELDS.some(
    (field) => explicit === undefined || !own(explicit, field),
  );
  const projectLayer = !needsFileConfig || !projectTrust
    ? absentLayer()
    : readConfigLayer(projectPath, fileReader);
  const unresolvedAfterProject = needsFileConfig && (
    projectLayer.kind === "absent" ||
    (projectLayer.kind === "valid" && RUNTIME_CONFIG_FIELDS.some((field) => {
      if (explicit !== undefined && own(explicit, field)) return false;
      return projectLayer.values === undefined || !own(projectLayer.values, field);
    }))
  );
  const userLayer = !unresolvedAfterProject
    ? absentLayer()
    : readConfigLayer(userPath, fileReader);

  const diagnostics: RuntimeConfigDiagnostic[] = [];
  for (const [source, layer] of [["project", projectLayer], ["user", userLayer]] as const) {
    for (const field of layer.unknownFields) diagnostics.push(diagnosticForUnknownField(source, field));
  }

  const values: Record<RuntimeConfigField, number> = { ...DEFAULT_RUNTIME_CONFIG };
  const sources: Record<RuntimeConfigField, RuntimeConfigSource> = {
    maxDepth: "builtin_default",
    maxChildrenPerAgent: "builtin_default",
    maxAgentsPerTree: "builtin_default",
    waitTimeoutMinMs: "builtin_default",
    waitTimeoutMaxMs: "builtin_default",
  };

  for (const field of RUNTIME_CONFIG_FIELDS) {
    if (explicit !== undefined && own(explicit, field)) {
      values[field] = explicit[field] as number;
      sources[field] = "root_argument";
      continue;
    }

    let selected: RuntimeConfigSource = "builtin_default";
    let selectedValue: number | undefined;
    for (const [source, layer] of [["project", projectLayer], ["user", userLayer]] as const) {
      if (layer.kind === "absent") continue;
      if (layer.kind === "invalid") {
        diagnostics.push(diagnosticForInvalidLayer(source, layer, field));
        selected = "builtin_default_after_invalid_layer";
        selectedValue = DEFAULT_RUNTIME_CONFIG[field];
        break;
      }
      const layerValues = layer.values;
      if (layerValues === undefined || !own(layerValues, field)) continue;
      let candidate: unknown;
      try {
        candidate = layerValues[field];
      } catch {
        diagnostics.push(diagnosticForInvalidValue(source, field));
        selected = "builtin_default_after_invalid_layer";
        selectedValue = DEFAULT_RUNTIME_CONFIG[field];
        break;
      }
      if (!isValidRuntimeConfigValue(field, candidate)) {
        diagnostics.push(diagnosticForInvalidValue(source, field));
        selected = "builtin_default_after_invalid_layer";
        selectedValue = DEFAULT_RUNTIME_CONFIG[field];
        break;
      }
      selected = source;
      selectedValue = candidate;
      break;
    }
    values[field] = selectedValue ?? DEFAULT_RUNTIME_CONFIG[field];
    sources[field] = selected;
  }

  // 逐字段校验完成后再检查跨字段一致性：显式根参数的冲突直接拒绝启动；
  // 项目/用户配置的冲突则整体回退内置默认，并对涉及的配置层字段逐项诊断。
  if (values.waitTimeoutMinMs > values.waitTimeoutMaxMs) {
    const explicitMin = explicit !== undefined && own(explicit, "waitTimeoutMinMs");
    const explicitMax = explicit !== undefined && own(explicit, "waitTimeoutMaxMs");
    if (explicitMin || explicitMax) {
      throw new InvalidRootRuntimeConfigError(
        explicitMin ? "waitTimeoutMinMs" : "waitTimeoutMaxMs",
        "等待时长下限不得大于上限",
      );
    }
    for (const field of ["waitTimeoutMinMs", "waitTimeoutMaxMs"] as const) {
      const source = sources[field];
      if (source === "project" || source === "user") {
        diagnostics.push(diagnosticForInconsistentBounds(source, field));
        sources[field] = "builtin_default_after_invalid_layer";
      }
      values[field] = DEFAULT_RUNTIME_CONFIG[field];
    }
  }

  return {
    config: freezeRecord(values),
    sources: freezeRecord(sources),
    diagnostics: Object.freeze(diagnostics),
  };
}

export function resolveRuntimeConfig(
  options: RootRuntimeContextOptions = {},
  fileReader?: RuntimeConfigFileReader,
): RuntimeConfigResolution {
  return resolveRuntimeConfigInternal(captureRuntimeConfigInputs(options), fileReader);
}

function createChildMetadata(
  identity: ChildRuntimeIdentity,
  controllerMetadata: Readonly<RootRuntimeControllerMetadata>,
  config: RuntimeConfig,
): Readonly<ChildRuntimeMetadata> {
  return freezeRecord({
    ...(controllerMetadata?.rootId === undefined ? {} : { rootId: controllerMetadata.rootId }),
    parentAgentId: identity.parentAgentId,
    agentId: identity.agentId,
    depth: identity.depth,
    maxDepth: config.maxDepth,
    maxChildrenPerAgent: config.maxChildrenPerAgent,
    maxAgentsPerTree: config.maxAgentsPerTree,
    waitTimeoutMinMs: config.waitTimeoutMinMs,
    waitTimeoutMaxMs: config.waitTimeoutMaxMs,
    managementEnabled: identity.managementEnabled !== false,
    ...(identity.templateId === undefined ? {} : { templateId: identity.templateId }),
    ...(identity.name === undefined ? {} : { name: identity.name }),
    ...(controllerMetadata?.protocolVersion === undefined
      ? {}
      : { protocolVersion: controllerMetadata.protocolVersion }),
  });
}

class ChildRuntimeContextImpl implements ChildRuntimeContext {
  readonly cwd: string;
  readonly projectTrust: boolean;
  readonly environment: Readonly<Record<string, string>>;
  readonly config: RuntimeConfig;
  readonly metadata: Readonly<ChildRuntimeMetadata>;
  readonly resolvePath: (path: string) => string;
  readonly createChildRuntimeContext: (identity: ChildRuntimeIdentity) => ChildRuntimeContext;

  constructor(
    cwd: string,
    projectTrust: boolean,
    environment: Readonly<Record<string, string>>,
    config: RuntimeConfig,
    metadata: Readonly<ChildRuntimeMetadata>,
    createChild: (identity: ChildRuntimeIdentity) => ChildRuntimeContext,
  ) {
    this.cwd = cwd;
    this.projectTrust = projectTrust;
    this.environment = environment;
    this.config = config;
    this.metadata = metadata;
    this.resolvePath = (path: string) => safePath(this.cwd, path);
    this.createChildRuntimeContext = createChild;
    Object.freeze(this);
  }

  toJSON(): Record<string, unknown> {
    return {
      projectTrust: this.projectTrust,
      config: this.config,
      metadata: this.metadata,
    };
  }
}

class RootRuntimeContextImpl implements RootRuntimeContext {
  readonly cwd: string;
  readonly projectTrust: boolean;
  readonly environment: Readonly<Record<string, string>>;
  readonly config: RuntimeConfig;
  readonly configSources: Readonly<Record<RuntimeConfigField, RuntimeConfigSource>>;
  readonly diagnostics: readonly RuntimeConfigDiagnostic[];
  readonly resolvePath: (path: string) => string;
  readonly createChildRuntimeContext: (identity: ChildRuntimeIdentity) => ChildRuntimeContext;
  readonly notifyDiagnostics: (context: RuntimeUiContext | null | undefined) => boolean;

  constructor(
    cwd: string,
    projectTrust: boolean,
    environment: Readonly<Record<string, string>>,
    resolution: RuntimeConfigResolution,
    controllerMetadata: Readonly<RootRuntimeControllerMetadata>,
  ) {
    this.cwd = cwd;
    this.projectTrust = projectTrust;
    this.environment = environment;
    this.config = resolution.config;
    this.configSources = resolution.sources;
    this.diagnostics = resolution.diagnostics;
    this.resolvePath = (path: string) => safePath(this.cwd, path);
    let diagnosticsNotified = false;
    const createChild = (identity: ChildRuntimeIdentity): ChildRuntimeContext => {
      const metadata = createChildMetadata(identity, controllerMetadata, this.config);
      const childEnvironment: Record<string, string> = { ...this.environment };
      // 启动环境始终回到根快照，再由控制器追加当前节点元数据。
      appendInternalEnvironmentMetadata(childEnvironment, metadata);
      return new ChildRuntimeContextImpl(
        this.cwd,
        this.projectTrust,
        freezeRecord(childEnvironment),
        this.config,
        metadata,
        createChild,
      );
    };
    this.createChildRuntimeContext = createChild;
    this.notifyDiagnostics = (context: RuntimeUiContext | null | undefined) => {
      if (diagnosticsNotified) return false;
      if (
        this.diagnostics.length === 0 ||
        context?.hasUI !== true ||
        typeof context.ui?.notify !== "function"
      ) {
        return false;
      }
      diagnosticsNotified = true;
      return notifyRuntimeConfigDiagnostics(this.diagnostics, context);
    };
    Object.freeze(this);
  }

  toJSON(): Record<string, unknown> {
    // 环境快照供启动器内部使用，但不会随着上下文/树状态序列化。
    return {
      projectTrust: this.projectTrust,
      config: this.config,
      configSources: this.configSources,
      diagnostics: this.diagnostics,
    };
  }
}

/** 捕获根会话的固定工作基础；调用一次后返回的对象不会重新读取环境或配置。 */
export function captureRootRuntimeContext(
  options: RootRuntimeContextOptions = {},
  fileReader?: RuntimeConfigFileReader,
): RootRuntimeContext {
  // 先校验显式根参数，非法时不读取配置或环境，也不建立运行中的诊断。
  const inputs = captureRuntimeConfigInputs(options);
  const environment = snapshotEnvironment(options.environment);
  const controllerMetadata = snapshotControllerMetadata(options.controllerMetadata);
  // 将已捕获的工作目录和信任结果传入解析器，避免解析阶段再次读取可变宿主状态。
  const resolution = resolveRuntimeConfigInternal(inputs, fileReader);
  const context = new RootRuntimeContextImpl(
    inputs.cwd,
    inputs.projectTrust,
    environment,
    resolution,
    controllerMetadata,
  );
  context.notifyDiagnostics(options.uiContext);
  return context;
}

/**
 * 根控制器使用的单次捕获容器。它不会因为子代理创建或父进程环境变化而重新解析。
 */
export class RootRuntimeContextStore {
  private context: RootRuntimeContext | undefined;

  capture(
    options: RootRuntimeContextOptions = {},
    fileReader?: RuntimeConfigFileReader,
  ): RootRuntimeContext {
    if (this.context !== undefined) return this.context;
    this.context = captureRootRuntimeContext(options, fileReader);
    return this.context;
  }

  get(): RootRuntimeContext | undefined {
    return this.context;
  }
}

export function createChildRuntimeContext(
  root: Pick<RootRuntimeContext, "createChildRuntimeContext">,
  identity: ChildRuntimeIdentity,
): ChildRuntimeContext {
  return root.createChildRuntimeContext(identity);
}

export function formatRuntimeConfigDiagnostic(diagnostic: RuntimeConfigDiagnostic): string {
  const source = diagnostic.source === "project" ? "Project" : "User";
  const field = safeDiagnosticField(diagnostic.field);
  switch (diagnostic.reason) {
    case "unknown_field":
      return `${source} config contains unknown field ${field}; adopted value: ignored`;
    case "file_unreadable":
      return `${source} config is unreadable; using default value ${String(diagnostic.adoptedValue)} for ${field}`;
    case "invalid_json":
      return `${source} config contains invalid JSON; using default value ${String(diagnostic.adoptedValue)} for ${field}`;
    case "invalid_shape":
      return `${source} config has an invalid structure; using default value ${String(diagnostic.adoptedValue)} for ${field}`;
    case "invalid_value":
      return `${source} config field ${field} has an invalid value; using default value ${String(diagnostic.adoptedValue)}`;
    case "inconsistent_bounds":
      return `${source} config field ${field} conflicts with the other wait timeout bound; using default value ${String(diagnostic.adoptedValue)}`;
  }
}

export function formatRuntimeConfigDiagnostics(
  diagnostics: readonly RuntimeConfigDiagnostic[],
): string {
  if (diagnostics.length === 0) return "";
  return diagnostics.map(formatRuntimeConfigDiagnostic).join("; ");
}

/** 只通过 UI notify 汇总一次诊断；无 UI 或通知失败时保持静默。 */
export function notifyRuntimeConfigDiagnostics(
  diagnostics: readonly RuntimeConfigDiagnostic[],
  context: RuntimeUiContext | null | undefined,
): boolean {
  if (diagnostics.length === 0 || context?.hasUI !== true || typeof context.ui?.notify !== "function") {
    return false;
  }
  try {
    (context.ui.notify as (message: string, type: string) => void)(
      formatRuntimeConfigDiagnostics(diagnostics),
      "warning",
    );
    return true;
  } catch {
    return false;
  }
}
