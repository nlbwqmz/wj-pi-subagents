import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import type {
  AvailableHostCapabilities,
  ExtensionApiSurface,
} from "../src/host-gate.ts";
import {
  createWjPiSubagentsRuntimeActivator,
} from "../src/wj-pi-subagents-runtime.ts";

const FIXTURE_CWD = resolve("wait-tool-registration-fixtures");
const FIXTURE_USER_DIR = resolve("wait-tool-registration-fixtures", "user-agent");

interface RegisteredToolView {
  readonly name?: unknown;
  readonly description?: unknown;
  readonly parameters?: {
    readonly properties?: {
      readonly timeout_ms?: { readonly minimum?: number; readonly maximum?: number };
    };
  };
  readonly outputSchema?: unknown;
  readonly annotations?: unknown;
  readonly namespace?: unknown;
}

/** 只取可序列化的声明字段，函数型 execute/render 不参与深比较。 */
function declarationOf(tool: RegisteredToolView | undefined): RegisteredToolView | undefined {
  if (tool === undefined) return undefined;
  return {
    name: tool.name,
    description: tool.description,
    ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
    outputSchema: tool.outputSchema,
    annotations: tool.annotations,
    namespace: tool.namespace,
  };
}

class FakeReloadEventBus {
  on(_channel: string, _handler: (data: unknown) => void): () => void {
    return () => {};
  }

  emit(_channel: string, _data: unknown): void {}
}

class FakeExtensionApi {
  readonly events = new FakeReloadEventBus();
  private readonly handlers = new Map<string, Array<(event: unknown, context: unknown) => unknown>>();
  private readonly tools: unknown[] = [];
  private activeTools: string[] = ["read"];

  on(event: string, handler: (event: unknown, context: unknown) => unknown): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  registerTool(tool: unknown): void {
    this.tools.push(tool);
  }

  registerCommand(_name: string, _options: unknown): void {}

  registerMessageRenderer(_customType: string, _renderer: unknown): void {}

  getActiveTools(): string[] {
    return [...this.activeTools];
  }

  getAllTools(): unknown[] {
    return [...this.tools];
  }

  setActiveTools(tools: readonly string[]): void {
    this.activeTools = [...tools];
  }

  sendMessage(_message: unknown, _options?: unknown): void {}

  async emit(event: string, value: unknown, context: unknown): Promise<unknown> {
    let result: unknown;
    for (const handler of this.handlers.get(event) ?? []) {
      result = await handler(value, context);
    }
    return result;
  }

  findTool(name: string): RegisteredToolView | undefined {
    for (let index = this.tools.length - 1; index >= 0; index -= 1) {
      const candidate = this.tools[index];
      if (typeof candidate === "object" && candidate !== null
        && (candidate as { readonly name?: unknown }).name === name) {
        return candidate as RegisteredToolView;
      }
    }
    return undefined;
  }
}

function rootContext() {
  return {
    cwd: FIXTURE_CWD,
    mode: "print",
    hasUI: false,
    isProjectTrusted: () => false,
  };
}

function activate(api: FakeExtensionApi, rootArguments?: unknown): Promise<void> {
  const activator = createWjPiSubagentsRuntimeActivator({
    environment: { PI_CODING_AGENT_DIR: FIXTURE_USER_DIR },
    ...(rootArguments === undefined ? {} : { rootArguments }),
    templateFileSystem: {
      readDirectory: () => [],
      readFile: () => {
        throw new Error("unexpected template read");
      },
    },
  });
  return Promise.resolve(activator(
    api as unknown as ExtensionApiSurface,
    {
      ok: true,
      nodeVersion: process.versions.node,
      piVersion: "1.2.0",
      platform: process.platform,
      processTreeAdapter: {} as never,
    } as AvailableHostCapabilities,
  ));
}

test("默认配置下会话启动不重注册 wait_agent 声明", async () => {
  const api = new FakeExtensionApi();
  const context = rootContext();
  await activate(api);

  const registeredBefore = api.getAllTools().length;
  const declarationBefore = declarationOf(api.findTool("wait_agent"));
  assert.equal(registeredBefore, 8);
  assert.equal(declarationBefore?.parameters?.properties?.timeout_ms?.minimum, 10_000);
  assert.equal(declarationBefore?.parameters?.properties?.timeout_ms?.maximum, 600_000);

  await api.emit("session_start", { type: "session_start", reason: "startup" }, context);

  assert.equal(api.getAllTools().length, registeredBefore);
  assert.deepEqual(declarationOf(api.findTool("wait_agent")), declarationBefore);

  await api.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, context);
});

test("自定义等待上下限在会话启动后同步工具声明与系统提示", async () => {
  const api = new FakeExtensionApi();
  const context = rootContext();
  await activate(api, { waitTimeoutMinMs: 20_000, waitTimeoutMaxMs: 40_000 });

  const registeredBefore = api.getAllTools().length;
  await api.emit("session_start", { type: "session_start", reason: "startup" }, context);

  // 重注册使用同一 provider 与协调器，八工具集合完整替换一次。
  assert.equal(api.getAllTools().length, registeredBefore * 2);
  const declaration = api.findTool("wait_agent");
  assert.equal(declaration?.parameters?.properties?.timeout_ms?.minimum, 20_000);
  assert.equal(declaration?.parameters?.properties?.timeout_ms?.maximum, 40_000);
  assert.match(String(declaration?.description), /between 20000 and 40000/u);
  assert.match(String(declaration?.description), /defaults to 30000/u);

  const promptResult = await api.emit(
    "before_agent_start",
    { systemPrompt: "base" },
    context,
  ) as { readonly systemPrompt?: string } | undefined;
  assert.match(promptResult?.systemPrompt ?? "", /20000ms\.\.40000ms/u);
  assert.match(promptResult?.systemPrompt ?? "", /默认 30000ms/u);

  await api.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, context);
});

test("固定等待上下限的系统提示声明为固定值", async () => {
  const api = new FakeExtensionApi();
  const context = rootContext();
  await activate(api, { waitTimeoutMinMs: 30_000, waitTimeoutMaxMs: 30_000 });
  await api.emit("session_start", { type: "session_start", reason: "startup" }, context);

  const promptResult = await api.emit(
    "before_agent_start",
    { systemPrompt: "base" },
    context,
  ) as { readonly systemPrompt?: string } | undefined;
  assert.match(promptResult?.systemPrompt ?? "", /固定等待时间 30000ms（不允许其他值）/u);

  await api.emit("session_shutdown", { type: "session_shutdown", reason: "quit" }, context);
});
