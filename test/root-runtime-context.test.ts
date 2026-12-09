import assert from "node:assert/strict";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import test from "node:test";
import { PI_AGENT_DIR_ENV_KEY, resolvePiAgentDir } from "../src/pi-agent-dir.ts";
import {
  captureRootRuntimeContext,
  createChildRuntimeContext,
  formatRuntimeConfigDiagnostics,
  notifyRuntimeConfigDiagnostics,
  resolveRuntimeConfig,
  InvalidRootRuntimeConfigError,
  RootRuntimeContextStore,
  RUNTIME_EPHEMERAL_ENV_KEYS,
  RUNTIME_INTERNAL_ENV_KEYS,
  type RuntimeConfigFileReader,
  type RootRuntimeContext,
} from "../src/root-runtime-context.ts";

type ConfigFileContent = string | Uint8Array | Error;

function missingConfigFile(): Error {
  const error = new Error("缺少配置文件");
  Object.assign(error, { code: "ENOENT" });
  return error;
}

/** 显式注入的用户级 Pi agent 目录；用例不依赖宿主环境或真实 home。 */
const USER_AGENT_DIR = resolve("runtime-context-fixtures", "user-agent");

function userEnvironment(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { [PI_AGENT_DIR_ENV_KEY]: USER_AGENT_DIR, ...extra };
}

function configFilePaths(cwd: string): { project: string; user: string } {
  return {
    project: join(resolve(cwd), ".pi", "wj-pi-subagents.json"),
    user: join(USER_AGENT_DIR, "wj-pi-subagents.json"),
  };
}

function fixtureCwd(...segments: string[]): string {
  return resolve("runtime-context-fixtures", ...segments);
}

function configReader(
  files: ReadonlyMap<string, ConfigFileContent>,
  observedPaths?: string[],
): RuntimeConfigFileReader {
  return {
    readFile(path): Uint8Array {
      observedPaths?.push(path);
      const value = files.get(path);
      if (value === undefined) throw missingConfigFile();
      if (value instanceof Error) throw value;
      return typeof value === "string" ? Buffer.from(value, "utf8") : value;
    },
  };
}

test("运行时环境变量统一使用 WJ_PI_SUBAGENTS_ 前缀", () => {
  const keys = [
    ...Object.values(RUNTIME_INTERNAL_ENV_KEYS),
    ...Object.values(RUNTIME_EPHEMERAL_ENV_KEYS),
  ];

  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every((key) => key.startsWith("WJ_PI_SUBAGENTS_")));
});

test("根上下文只捕获一次 cwd、信任和环境，并让子代理沿用快照", () => {
  const rootCwd = fixtureCwd("workspace", "project");
  const otherCwd = fixtureCwd("other-project");
  const root = captureRootRuntimeContext({
    cwd: rootCwd,
    projectTrust: true,
    environment: userEnvironment({
      PI_SECRET_CANARY: "top-secret",
      STABLE_VALUE: "root",
    }),
  });

  const requestedChildIdentity = {
    parentAgentId: "root",
    agentId: "child",
    depth: 1,
    cwd: otherCwd,
    projectTrust: false,
    environment: {
      STABLE_VALUE: "overridden",
      EXPANDED_VALUE: "should-not-appear",
    },
  };
  const child = createChildRuntimeContext(root, requestedChildIdentity);

  assert.equal(root.cwd, rootCwd);
  assert.equal(child.cwd, root.cwd);
  assert.equal(child.projectTrust, true);
  assert.equal(child.environment.PI_SECRET_CANARY, "top-secret");
  assert.equal(child.environment.STABLE_VALUE, "root");
  assert.equal(child.environment.EXPANDED_VALUE, undefined);

  assert.equal(root.environment.STABLE_VALUE, "root");
  assert.equal(root.environment.EXPANDED_VALUE, undefined);
});

test("子代理只追加受控内部元数据，不把模板环境覆盖带入启动环境", () => {
  const controllerMetadata = { rootId: "fixed-root", protocolVersion: "1" };
  const root = captureRootRuntimeContext({
    cwd: ".",
    projectTrust: false,
    environment: {
      EXISTING: "value",
      WJ_PI_SUBAGENTS_AGENT_ID: "forged-agent",
      WJ_PI_SUBAGENTS_PROTOCOL_VERSION: "forged-version",
      WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MS: "1",
    },
    controllerMetadata,
  });
  controllerMetadata.rootId = "mutated-root";
  controllerMetadata.protocolVersion = "mutated-version";

  const requestedChildIdentity = {
    agentId: "child-id",
    parentAgentId: "parent-id",
    depth: 1,
    rootId: "attempted-override",
    protocolVersion: "attempted-override",
    environment: {
      EXISTING: "bad",
      LEAKED: "bad",
    },
  };
  const child = createChildRuntimeContext(root, requestedChildIdentity);

  assert.equal(child.environment.EXISTING, "value");
  assert.equal(child.environment.LEAKED, undefined);
  assert.equal(child.metadata.agentId, "child-id");
  assert.equal(child.metadata.parentAgentId, "parent-id");
  assert.equal(child.metadata.depth, 1);
  assert.equal(child.metadata.maxDepth, 2);
  assert.equal(child.metadata.waitTimeoutMinMs, 10_000);
  assert.equal(child.metadata.waitTimeoutMaxMs, 600_000);
  assert.equal(child.metadata.rootId, "fixed-root");
  assert.equal(child.metadata.protocolVersion, "1");
  assert.equal(child.environment.WJ_PI_SUBAGENTS_AGENT_ID, "child-id");
  assert.equal(child.environment.WJ_PI_SUBAGENTS_PROTOCOL_VERSION, "1");
  assert.equal(child.environment.WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MIN_MS, "10000");
  assert.equal(child.environment.WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MAX_MS, "600000");
  // 退役键既不能从快照带入，也不能被当作普通环境变量传递。
  assert.equal(child.environment.WJ_PI_SUBAGENTS_WAIT_TIMEOUT_MS, undefined);
  assert.notEqual(child.environment, root.environment);
  assert.doesNotMatch(JSON.stringify(child), /top-secret|PI_SECRET_CANARY/);
});

test("多层后代始终从根环境派生，不继承中间父代理的内部环境", () => {
  const root = captureRootRuntimeContext({
    environment: { ROOT_VALUE: "stable" },
    controllerMetadata: { rootId: "root-id", protocolVersion: "1" },
  });
  const child = createChildRuntimeContext(root, {
    agentId: "child",
    parentAgentId: "root",
    depth: 1,
  });
  const grandchild = createChildRuntimeContext(child, {
    agentId: "grandchild",
    parentAgentId: "child",
    depth: 2,
  });

  assert.equal(grandchild.environment.ROOT_VALUE, "stable");
  assert.equal(grandchild.environment.WJ_PI_SUBAGENTS_AGENT_ID, "grandchild");
  assert.equal(grandchild.environment.WJ_PI_SUBAGENTS_PARENT_AGENT_ID, "child");
  assert.equal(grandchild.environment.WJ_PI_SUBAGENTS_ROOT_ID, "root-id");
  assert.equal(grandchild.environment.WJ_PI_SUBAGENTS_MAX_DEPTH, "2");
  assert.equal(grandchild.environment.WJ_PI_SUBAGENTS_PROTOCOL_VERSION, "1");
});

test("固定 cwd 只作为相对路径基点，不形成 cwd 沙箱", () => {
  const cwd = fixtureCwd("workspace", "project");
  const root = captureRootRuntimeContext({ cwd });
  const relativePath = join("notes", "todo.md");
  const parentPath = join("..", "outside.txt");
  const externalPath = fixtureCwd("outside.txt");

  assert.equal(root.resolvePath(relativePath), resolve(cwd, relativePath));
  assert.equal(root.resolvePath(parentPath), resolve(cwd, parentPath));
  assert.equal(root.resolvePath(externalPath), externalPath);
});

test("根上下文的 JSON 表示不泄露环境秘密", () => {
  const root: RootRuntimeContext = captureRootRuntimeContext({
    environment: { API_KEY: "secret-value" },
  });

  assert.doesNotMatch(JSON.stringify(root), /secret-value/);
  assert.doesNotMatch(JSON.stringify(root), /API_KEY/);
});

test("根参数、可信项目、用户配置按字段优先级解析并冻结结果", () => {
  const cwd = fixtureCwd("workspace", "priority");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    rootArguments: { maxDepth: 3 },
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [paths.project, JSON.stringify({ maxDepth: 5, maxChildrenPerAgent: 7 })],
    [paths.user, JSON.stringify({
      maxDepth: 6,
      maxChildrenPerAgent: 8,
      maxAgentsPerTree: 20,
      waitTimeoutMinMs: 120_000,
      waitTimeoutMaxMs: 300_000,
    })],
  ])));

  assert.deepEqual(result.config, {
    maxDepth: 3,
    maxChildrenPerAgent: 7,
    maxAgentsPerTree: 20,
    waitTimeoutMinMs: 120_000,
    waitTimeoutMaxMs: 300_000,
  });
  assert.deepEqual(result.sources, {
    maxDepth: "root_argument",
    maxChildrenPerAgent: "project",
    maxAgentsPerTree: "user",
    waitTimeoutMinMs: "user",
    waitTimeoutMaxMs: "user",
  });
  assert.deepEqual(result.diagnostics, []);
  assert.throws(() => Object.assign(result.config, { maxDepth: 8 }), TypeError);
});

test("所有字段都有显式根参数时不读取低优先级配置", () => {
  let reads = 0;
  const result = resolveRuntimeConfig({
    rootArguments: {
      maxDepth: 3,
      maxChildrenPerAgent: 5,
      maxAgentsPerTree: 20,
      waitTimeoutMinMs: 20_000,
      waitTimeoutMaxMs: 40_000,
    },
    projectTrust: true,
  }, {
    readFile: () => {
      reads += 1;
      return Buffer.from("{broken}", "utf8");
    },
  });

  assert.equal(reads, 0);
  assert.deepEqual(result.diagnostics, []);
});

test("未信任项目不读取项目配置，并使用用户层", () => {
  let projectReads = 0;
  const cwd = fixtureCwd("private", "project");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: false,
    environment: userEnvironment(),
  }, {
    readFile: (path) => {
      if (path === paths.project) projectReads += 1;
      if (path === paths.user) return Buffer.from(JSON.stringify({ maxDepth: 4 }), "utf8");
      return Buffer.from(JSON.stringify({ maxDepth: 9 }), "utf8");
    },
  });

  assert.equal(projectReads, 0);
  assert.equal(result.config.maxDepth, 4);
  assert.equal(result.sources.maxDepth, "user");
});

test("项目层字段非法时直接采用默认值，不回退用户层", () => {
  const cwd = fixtureCwd("workspace", "invalid-field");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [paths.project, JSON.stringify({ maxDepth: 99, maxChildrenPerAgent: 6 })],
    [paths.user, JSON.stringify({ maxDepth: 5, maxChildrenPerAgent: 8, maxAgentsPerTree: 24 })],
  ])));

  assert.equal(result.config.maxDepth, 2);
  assert.equal(result.sources.maxDepth, "builtin_default_after_invalid_layer");
  assert.equal(result.config.maxChildrenPerAgent, 6);
  assert.equal(result.config.maxAgentsPerTree, 24);
  assert.equal(result.diagnostics.some((item) => item.field === "maxDepth" && item.reason === "invalid_value"), true);
});

test("配置文件不可读时受影响字段采用默认值且不暴露底层异常", () => {
  const cwd = fixtureCwd("private", "project");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, {
    readFile: (path) => {
      if (path === paths.project) {
        const error = new Error("D:\\secret\\config-token");
        Object.assign(error, { code: "EACCES" });
        throw error;
      }
      return Buffer.from(JSON.stringify({ maxDepth: 7 }), "utf8");
    },
  });

  assert.equal(result.config.maxDepth, 2);
  assert.equal(result.config.maxAgentsPerTree, 16);
  assert.equal(result.config.waitTimeoutMinMs, 10_000);
  assert.equal(result.config.waitTimeoutMaxMs, 600_000);
  assert.equal(result.diagnostics.length, 5);
  const serialized = JSON.stringify(result.diagnostics);
  assert.doesNotMatch(serialized, /private|secret|config-token|EACCES/);
});

test("坏 JSON、不可读文件和未知字段只产生脱敏 UI 诊断", () => {
  const paths: string[] = [];
  const cwd = fixtureCwd("secret", "project");
  const configPaths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, {
    readFile: (path) => {
      paths.push(path);
      if (path === configPaths.project) return Buffer.from("{broken-json", "utf8");
      return Buffer.from(JSON.stringify({ maxAgentsPerTree: 30, ignored: "SECRET-123" }), "utf8");
    },
  });

  assert.deepEqual(result.config, {
    maxDepth: 2,
    maxChildrenPerAgent: 4,
    maxAgentsPerTree: 16,
    waitTimeoutMinMs: 10_000,
    waitTimeoutMaxMs: 600_000,
  });
  assert.equal(result.diagnostics.length, 5);
  const text = formatRuntimeConfigDiagnostics(result.diagnostics);
  assert.doesNotMatch(text, /secret|SECRET-123|broken-json/);
  assert.equal(paths.length, 1);
  assert.equal(paths[0], configPaths.project);

  const unknownCwd = fixtureCwd("workspace", "unknown");
  const unknownPaths = configFilePaths(unknownCwd);
  const unknown = resolveRuntimeConfig({
    cwd: unknownCwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [unknownPaths.project, JSON.stringify({ maxDepth: 3, ignored: "SECRET-123" })],
    [unknownPaths.user, JSON.stringify({})],
  ])));
  assert.equal(unknown.config.maxDepth, 3);
  assert.equal(unknown.diagnostics.length, 1);
  assert.equal(unknown.diagnostics[0]?.adoptedValue, "ignored");
  assert.match(formatRuntimeConfigDiagnostics(unknown.diagnostics), /ignored/);
  assert.match(formatRuntimeConfigDiagnostics(unknown.diagnostics), /adopted value: ignored/);
  assert.doesNotMatch(formatRuntimeConfigDiagnostics(unknown.diagnostics), /SECRET-123/);

  const invalidShapeCwd = fixtureCwd("workspace", "invalid-shape");
  const invalidShapePaths = configFilePaths(invalidShapeCwd);
  const invalidShape = resolveRuntimeConfig({
    cwd: invalidShapeCwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [invalidShapePaths.project, JSON.stringify([])],
    [invalidShapePaths.user, JSON.stringify({ maxDepth: 8 })],
  ])));
  assert.equal(invalidShape.config.maxDepth, 2);
  assert.equal(invalidShape.diagnostics.every((item) => item.reason === "invalid_shape"), true);

  const notifications: Array<{ message: string; type: string }> = [];
  assert.equal(
    notifyRuntimeConfigDiagnostics(result.diagnostics, {
      hasUI: true,
      ui: { notify: (message: string, type: string) => notifications.push({ message, type }) },
    }),
    true,
  );
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.type, "warning");
  assert.equal(notifications[0]?.message, text);
  assert.equal(notifyRuntimeConfigDiagnostics(result.diagnostics, { hasUI: false }), false);
});

test("显式根参数类型、整数性和边界错误拒绝启动", () => {
  for (const [field, value] of [
    ["maxDepth", 0],
    ["maxChildrenPerAgent", 1.5],
    ["maxAgentsPerTree", "16"],
    ["waitTimeoutMinMs", 9_999],
    ["waitTimeoutMinMs", 10_000.5],
    ["waitTimeoutMaxMs", 1_800_001],
  ] as const) {
    assert.throws(
      () => resolveRuntimeConfig({ rootArguments: { [field]: value } }),
      (error: unknown) => error instanceof InvalidRootRuntimeConfigError
        && error.code === "invalid_root_runtime_config"
        && error.field === field,
    );
  }

  assert.throws(
    () => captureRootRuntimeContext({ rootArguments: { maxDepth: "SECRET-CANARY" } }),
    (error: unknown) => error instanceof InvalidRootRuntimeConfigError
      && !String(error).includes("SECRET-CANARY"),
  );

  assert.throws(
    () => resolveRuntimeConfig({ rootArguments: undefined }),
    (error: unknown) => error instanceof InvalidRootRuntimeConfigError
      && error.field === "config",
  );
});

test("五个配额字段接受规范规定的边界值", () => {
  const result = resolveRuntimeConfig({
    rootArguments: {
      maxDepth: 1,
      maxChildrenPerAgent: 16,
      maxAgentsPerTree: 64,
      waitTimeoutMinMs: 10_000,
      waitTimeoutMaxMs: 1_800_000,
    },
  });
  assert.deepEqual(result.config, {
    maxDepth: 1,
    maxChildrenPerAgent: 16,
    maxAgentsPerTree: 64,
    waitTimeoutMinMs: 10_000,
    waitTimeoutMaxMs: 1_800_000,
  });
});

test("配置文件只从固定项目和用户位置读取 UTF-8 JSON", () => {
  const cwd = fixtureCwd("workspace", "fixed-config");
  const paths = configFilePaths(cwd);
  const observedPaths: string[] = [];
  const options = {
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
    projectConfigPath: fixtureCwd("attempted-override", "project.json"),
    userConfigPath: fixtureCwd("attempted-override", "user.json"),
    homeDir: fixtureCwd("attempted-override"),
  };
  const result = resolveRuntimeConfig(options, configReader(new Map([
    [paths.project, `\ufeff${JSON.stringify({ maxDepth: 4, maxChildrenPerAgent: 9 })}`],
    [paths.user, JSON.stringify({
      maxDepth: 5,
      maxAgentsPerTree: 32,
      waitTimeoutMinMs: 90_000,
      waitTimeoutMaxMs: 240_000,
    })],
  ]), observedPaths));

  assert.deepEqual(result.config, {
    maxDepth: 4,
    maxChildrenPerAgent: 9,
    maxAgentsPerTree: 32,
    waitTimeoutMinMs: 90_000,
    waitTimeoutMaxMs: 240_000,
  });
  assert.deepEqual(observedPaths, [paths.project, paths.user]);
});

test("用户级 agent 目录跟随 PI_CODING_AGENT_DIR，未设置或空串时回退默认位置", () => {
  const customAgentDir = fixtureCwd("custom-agent");
  assert.equal(PI_AGENT_DIR_ENV_KEY, "PI_CODING_AGENT_DIR");
  assert.equal(resolvePiAgentDir({ [PI_AGENT_DIR_ENV_KEY]: customAgentDir }), customAgentDir);
  assert.equal(resolvePiAgentDir({ [PI_AGENT_DIR_ENV_KEY]: "~" }), homedir());
  assert.equal(
    resolvePiAgentDir({ [PI_AGENT_DIR_ENV_KEY]: "~/custom-agent" }),
    join(homedir(), "custom-agent"),
  );
  assert.equal(resolvePiAgentDir({}), join(homedir(), ".pi", "agent"));
  assert.equal(resolvePiAgentDir({ [PI_AGENT_DIR_ENV_KEY]: "" }), join(homedir(), ".pi", "agent"));
  const relative = resolvePiAgentDir({ [PI_AGENT_DIR_ENV_KEY]: "relative-agent-dir" });
  assert.equal(relative, resolve("relative-agent-dir"));
  assert.equal(isAbsolute(relative), true);

  if (process.platform === "win32") {
    assert.equal(
      resolvePiAgentDir({ [PI_AGENT_DIR_ENV_KEY]: "~\\custom-agent" }),
      join(homedir(), "custom-agent"),
    );
  }
});

test("用户级配置从 PI_CODING_AGENT_DIR 读取，~ 展开为 home 且空串回退默认位置", () => {
  const cwd = fixtureCwd("workspace", "user-agent-dir");
  const customAgentDir = fixtureCwd("custom-agent-dir");
  const customPath = join(customAgentDir, "wj-pi-subagents.json");
  const decoyPath = join(homedir(), ".pi", "agent", "wj-pi-subagents.json");
  const observedPaths: string[] = [];
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: false,
    environment: { [PI_AGENT_DIR_ENV_KEY]: customAgentDir },
  }, configReader(new Map([
    [customPath, JSON.stringify({ maxDepth: 6, waitTimeoutMinMs: 30_000, waitTimeoutMaxMs: 60_000 })],
    [decoyPath, JSON.stringify({ maxDepth: 3 })],
  ]), observedPaths));

  assert.equal(result.config.maxDepth, 6);
  assert.equal(result.config.waitTimeoutMinMs, 30_000);
  assert.equal(result.config.waitTimeoutMaxMs, 60_000);
  assert.equal(result.sources.maxDepth, "user");
  assert.deepEqual(observedPaths, [customPath]);

  const tildePath = join(homedir(), "custom-pi-agent", "wj-pi-subagents.json");
  const tildeObserved: string[] = [];
  const tildeResult = resolveRuntimeConfig({
    cwd,
    projectTrust: false,
    environment: { [PI_AGENT_DIR_ENV_KEY]: "~/custom-pi-agent" },
  }, configReader(new Map([[tildePath, JSON.stringify({ maxDepth: 7 })]]), tildeObserved));
  assert.equal(tildeResult.config.maxDepth, 7);
  assert.deepEqual(tildeObserved, [tildePath]);

  const emptyObserved: string[] = [];
  resolveRuntimeConfig({
    cwd,
    projectTrust: false,
    environment: { [PI_AGENT_DIR_ENV_KEY]: "" },
  }, configReader(new Map(), emptyObserved));
  assert.deepEqual(emptyObserved, [decoyPath]);
});

test("等待上下限字段只接受硬边界内整数，非法值逐字段回退默认", () => {
  const cwd = fixtureCwd("workspace", "invalid-wait-bounds");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [paths.project, JSON.stringify({
      waitTimeoutMinMs: 9_999,
      waitTimeoutMaxMs: 1_800_001,
    })],
  ])));

  assert.equal(result.config.waitTimeoutMinMs, 10_000);
  assert.equal(result.config.waitTimeoutMaxMs, 600_000);
  assert.equal(result.sources.waitTimeoutMinMs, "builtin_default_after_invalid_layer");
  assert.equal(result.sources.waitTimeoutMaxMs, "builtin_default_after_invalid_layer");
  assert.deepEqual(
    result.diagnostics.map((item) => [item.field, item.reason, item.adoptedValue]),
    [
      ["waitTimeoutMinMs", "invalid_value", 10_000],
      ["waitTimeoutMaxMs", "invalid_value", 600_000],
    ],
  );

  const fractionalCwd = fixtureCwd("workspace", "fractional-wait-bounds");
  const fractionalPaths = configFilePaths(fractionalCwd);
  const fractional = resolveRuntimeConfig({
    cwd: fractionalCwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [fractionalPaths.project, JSON.stringify({ waitTimeoutMinMs: 10_000.5 })],
  ])));
  assert.equal(fractional.config.waitTimeoutMinMs, 10_000);
  assert.equal(fractional.diagnostics.length, 1);
  assert.equal(fractional.diagnostics[0]?.reason, "invalid_value");
});

test("项目/用户配置的等待上下限冲突时整体回退并逐项诊断", () => {
  const cwd = fixtureCwd("workspace", "inconsistent-wait-bounds");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [paths.project, JSON.stringify({ waitTimeoutMinMs: 400_000 })],
    [paths.user, JSON.stringify({ waitTimeoutMaxMs: 200_000 })],
  ])));

  assert.equal(result.config.waitTimeoutMinMs, 10_000);
  assert.equal(result.config.waitTimeoutMaxMs, 600_000);
  assert.equal(result.sources.waitTimeoutMinMs, "builtin_default_after_invalid_layer");
  assert.equal(result.sources.waitTimeoutMaxMs, "builtin_default_after_invalid_layer");
  assert.deepEqual(
    result.diagnostics.map((item) => [item.field, item.reason, item.adoptedValue]),
    [
      ["waitTimeoutMinMs", "inconsistent_bounds", 10_000],
      ["waitTimeoutMaxMs", "inconsistent_bounds", 600_000],
    ],
  );
  const text = formatRuntimeConfigDiagnostics(result.diagnostics);
  assert.match(text, /conflicts with the other wait timeout bound/u);
  assert.doesNotMatch(text, /400000|200000/u);
});

test("显式根参数的等待上下限冲突拒绝启动", () => {
  assert.throws(
    () => resolveRuntimeConfig({
      rootArguments: { waitTimeoutMinMs: 400_000, waitTimeoutMaxMs: 200_000 },
    }),
    (error: unknown) => error instanceof InvalidRootRuntimeConfigError
      && error.code === "invalid_root_runtime_config"
      && error.field === "waitTimeoutMinMs",
  );

  const cwd = fixtureCwd("workspace", "explicit-max-conflict");
  const paths = configFilePaths(cwd);
  assert.throws(
    () => resolveRuntimeConfig({
      cwd,
      projectTrust: true,
      environment: userEnvironment(),
      rootArguments: { waitTimeoutMaxMs: 200_000 },
    }, configReader(new Map([
      [paths.project, JSON.stringify({ waitTimeoutMinMs: 400_000 })],
    ]))),
    (error: unknown) => error instanceof InvalidRootRuntimeConfigError
      && error.field === "waitTimeoutMaxMs",
  );
});

test("旧 waitTimeoutMs 配置键按未知字段忽略", () => {
  const cwd = fixtureCwd("workspace", "retired-wait-key");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map([
    [paths.project, JSON.stringify({ waitTimeoutMs: 120_000 })],
  ])));

  assert.deepEqual(result.config, {
    maxDepth: 2,
    maxChildrenPerAgent: 4,
    maxAgentsPerTree: 16,
    waitTimeoutMinMs: 10_000,
    waitTimeoutMaxMs: 600_000,
  });
  assert.deepEqual(
    result.diagnostics.map((item) => [item.field, item.reason, item.adoptedValue]),
    [["waitTimeoutMs", "unknown_field", "ignored"]],
  );
});

test("无效 UTF-8 配置不会被替换字符悄悄接受", () => {
  const cwd = fixtureCwd("workspace", "invalid-utf8");
  const paths = configFilePaths(cwd);
  const result = resolveRuntimeConfig({
    cwd,
    projectTrust: true,
    environment: userEnvironment(),
  }, configReader(new Map<string, ConfigFileContent>([
    [paths.project, Buffer.from([0x7b, 0xff, 0x7d])],
    [paths.user, JSON.stringify({ maxDepth: 8 })],
  ])));
  assert.equal(result.config.maxDepth, 2);
  assert.equal(result.sources.maxDepth, "builtin_default_after_invalid_layer");
  assert.equal(result.diagnostics.every((item) => item.reason === "invalid_json"), true);
});

test("根上下文存储只捕获一次，配置诊断在根 UI 最多通知一次", () => {
  const store = new RootRuntimeContextStore();
  const paths = configFilePaths(".");
  const first = store.capture({
    cwd: ".",
    environment: userEnvironment({ STABLE: "first" }),
  }, configReader(new Map([[paths.user, JSON.stringify({ maxDepth: 0 })]])));
  const second = store.capture({
    cwd: "..",
    environment: userEnvironment({ STABLE: "second" }),
  });
  const notifications: string[] = [];
  const ui = {
    hasUI: true,
    ui: { notify: (message: string) => notifications.push(message) },
  };

  assert.equal(second, first);
  assert.equal(second.environment.STABLE, "first");
  assert.equal(second.config.maxDepth, 2);
  assert.equal(first.notifyDiagnostics(ui), true);
  assert.equal(first.notifyDiagnostics(ui), false);
  assert.equal(notifications.length, 1);
  assert.equal(Object.isFrozen(first), true);
});

test("根捕获不会在配置解析阶段再次读取 cwd 或 trust", () => {
  const cwd = fixtureCwd("workspace", "fixed");
  let cwdReads = 0;
  let trustReads = 0;
  const options = {
    get cwd(): string {
      cwdReads += 1;
      return cwd;
    },
    get projectTrust(): boolean {
      trustReads += 1;
      return true;
    },
  };

  const root = captureRootRuntimeContext(options, configReader(new Map()));
  assert.equal(root.cwd, cwd);
  assert.equal(root.projectTrust, true);
  assert.equal(cwdReads, 1);
  assert.equal(trustReads, 1);
});

test("根捕获可选地发送一次 UI-only 配置诊断，不触碰消息接口", () => {
  const sideEffects: string[] = [];
  const notifications: string[] = [];
  const uiContext = {
    hasUI: true,
    ui: {
      notify: (message: string) => notifications.push(message),
    },
    sendMessage: () => sideEffects.push("message"),
    sendUserMessage: () => sideEffects.push("user-message"),
  };
  const cwd = fixtureCwd("workspace", "ui-diagnostics");
  const paths = configFilePaths(cwd);
  const root = captureRootRuntimeContext({
    cwd,
    environment: userEnvironment(),
    uiContext,
  }, configReader(new Map([[paths.user, JSON.stringify({ unknownSecretField: "do-not-show" })]])));

  assert.equal(notifications.length, 1);
  assert.match(notifications[0] ?? "", /unknownSecretField/);
  assert.doesNotMatch(notifications[0] ?? "", /do-not-show/);
  assert.equal(
    root.notifyDiagnostics({
      hasUI: true,
      ui: { notify: (_message: string, _type: string): void => { sideEffects.push("again"); } },
    }),
    false,
  );
  assert.deepEqual(sideEffects, []);
});

test("UI 通知抛错时也不重复尝试或泄露配置异常", () => {
  const attempts: string[] = [];
  const cwd = fixtureCwd("workspace", "ui-error");
  const paths = configFilePaths(cwd);
  const root = captureRootRuntimeContext({
    cwd,
    environment: userEnvironment(),
  }, configReader(new Map([[paths.user, JSON.stringify({ maxDepth: 0 })]])));
  const first = root.notifyDiagnostics({
    hasUI: true,
    ui: {
      notify: () => {
        attempts.push("first");
        throw new Error("D:\\secret\\ui-path");
      },
    },
  });
  const second = root.notifyDiagnostics({
    hasUI: true,
    ui: { notify: () => attempts.push("second") },
  });

  assert.equal(first, false);
  assert.equal(second, false);
  assert.deepEqual(attempts, ["first"]);
});
