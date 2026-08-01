/** Covers non-activating memory registry handles and memory.recall role selection. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";

const getLoadedRuntimePluginRegistryMock = vi.hoisted(() =>
  vi.fn<typeof import("./active-runtime-registry.js").getLoadedRuntimePluginRegistry>(),
);
const loadRuntimePluginRegistryHandleMock = vi.hoisted(() =>
  vi.fn<
    typeof import("./runtime/standalone-runtime-registry-loader.js").loadRuntimePluginRegistryHandle
  >(),
);
const getMemoryRuntimeMock = vi.hoisted(() =>
  vi.fn<typeof import("./memory-state.js").getMemoryRuntime>(),
);
const getMemoryRuntimeForPluginMock = vi.hoisted(() =>
  vi.fn<typeof import("./memory-state.js").getMemoryRuntimeForPlugin>(),
);
const listMemoryRuntimeRegistrationsMock = vi.hoisted(() =>
  vi.fn<typeof import("./memory-state.js").listMemoryRuntimeRegistrations>(),
);
const resolveAgentWorkspaceDirMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/agent-scope.js").resolveAgentWorkspaceDir>(),
);
const resolveAgentConfigMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/agent-scope.js").resolveAgentConfig>((cfg, agentId) => {
    const agents = (cfg as { agents?: { list?: Array<{ id?: string }> } }).agents?.list ?? [];
    return agents.find((agent) => agent.id === agentId) as never;
  }),
);
const resolveDefaultAgentIdMock = vi.hoisted(() =>
  vi.fn<typeof import("../agents/agent-scope.js").resolveDefaultAgentId>(() => "main"),
);

vi.mock("../agents/agent-scope.js", () => ({
  listAgentEntries: (cfg: { agents?: { list?: unknown[] } }) => cfg.agents?.list ?? [],
  resolveAgentConfig: resolveAgentConfigMock,
  resolveAgentWorkspaceDir: resolveAgentWorkspaceDirMock,
  resolveDefaultAgentId: resolveDefaultAgentIdMock,
}));

vi.mock("./active-runtime-registry.js", () => ({
  getLoadedRuntimePluginRegistry: getLoadedRuntimePluginRegistryMock,
}));

vi.mock("./runtime/standalone-runtime-registry-loader.js", () => ({
  loadRuntimePluginRegistryHandle: loadRuntimePluginRegistryHandleMock,
}));

vi.mock("./memory-state.js", () => ({
  getMemoryRuntime: () => getMemoryRuntimeMock(),
  getMemoryRuntimeForPlugin: (pluginId: string) => getMemoryRuntimeForPluginMock(pluginId),
  listMemoryRuntimeRegistrations: () => listMemoryRuntimeRegistrationsMock(),
}));

import {
  closeActiveMemorySearchManager,
  closeActiveMemorySearchManagers,
  getActiveMemorySearchManager,
  resolveActiveMemoryBackendConfig,
} from "./memory-runtime.js";

function createRuntime() {
  return {
    getMemorySearchManager: vi.fn(async () => ({ manager: null, error: "no index" })),
    resolveMemoryBackendConfig: vi.fn(() => ({ backend: "builtin" as const })),
    closeMemorySearchManager: vi.fn(async () => {}),
    closeAllMemorySearchManagers: vi.fn(async () => {}),
  };
}

function createRegistry(pluginId: string, runtime = createRuntime()) {
  const registry = createEmptyPluginRegistry();
  registry.memoryCapabilities.push({ pluginId, capability: { runtime } });
  return { registry, runtime };
}

function expectMemoryRuntimeLoaded(config: OpenClawConfig, pluginIds: readonly string[]) {
  expect(getLoadedRuntimePluginRegistryMock).toHaveBeenCalledWith({ requiredPluginIds: pluginIds });
  expect(loadRuntimePluginRegistryHandleMock).toHaveBeenCalledWith({
    requiredPluginIds: pluginIds,
    loadOptions: {
      config,
      onlyPluginIds: pluginIds,
      workspaceDir: "/workspace/main",
    },
  });
}

describe("memory runtime handles", () => {
  beforeEach(() => {
    getLoadedRuntimePluginRegistryMock.mockReset().mockReturnValue(undefined);
    loadRuntimePluginRegistryHandleMock.mockReset();
    getMemoryRuntimeMock.mockReset().mockReturnValue(undefined);
    getMemoryRuntimeForPluginMock.mockReset().mockReturnValue(undefined);
    listMemoryRuntimeRegistrationsMock.mockReset().mockReturnValue([]);
    resolveAgentConfigMock.mockClear();
    resolveDefaultAgentIdMock.mockReset().mockReturnValue("main");
    resolveAgentWorkspaceDirMock
      .mockReset()
      .mockImplementation((_cfg, agentId: string) =>
        agentId === "research" ? "/workspace/research" : "/workspace/main",
      );
  });

  it("loads only the selected memory.recall plugin into a non-activating handle", async () => {
    const cfg = { plugins: { slots: { "memory.recall": "memory-lancedb" } } } as OpenClawConfig;
    const { registry, runtime } = createRegistry("memory-lancedb");
    loadRuntimePluginRegistryHandleMock.mockReturnValue(registry);

    await expect(getActiveMemorySearchManager({ cfg, agentId: "main" })).resolves.toEqual({
      manager: null,
      error: "no index",
    });
    expect(resolveActiveMemoryBackendConfig({ cfg, agentId: "main" })).toEqual({
      backend: "builtin",
    });

    expectMemoryRuntimeLoaded(cfg, ["memory-lancedb"]);
    expect(runtime.getMemorySearchManager).toHaveBeenCalledWith({
      cfg,
      agentId: "main",
      purpose: undefined,
    });
    expect(runtime.resolveMemoryBackendConfig).toHaveBeenCalledWith({ cfg, agentId: "main" });
  });

  it("uses memory.recall when it conflicts with deprecated plugins.slots.memory", async () => {
    const cfg = {
      plugins: { slots: { memory: "memory-core", "memory.recall": "memory-lancedb" } },
    } as OpenClawConfig;
    const { registry } = createRegistry("memory-lancedb");
    loadRuntimePluginRegistryHandleMock.mockReturnValue(registry);

    expect(resolveActiveMemoryBackendConfig({ cfg, agentId: "main" })).toEqual({
      backend: "builtin",
    });

    expectMemoryRuntimeLoaded(cfg, ["memory-lancedb"]);
  });

  it("uses agent-scoped memory.recall overrides and workspaces", async () => {
    const cfg = {
      plugins: { slots: { "memory.recall": "memory-core" } },
      agents: {
        list: [
          { id: "main" },
          { id: "research", plugins: { slots: { "memory.recall": "openclaw-honcho" } } },
        ],
      },
    } as OpenClawConfig;
    const { registry } = createRegistry("openclaw-honcho");
    loadRuntimePluginRegistryHandleMock.mockReturnValue(registry);

    expect(resolveActiveMemoryBackendConfig({ cfg, agentId: "research" })).toEqual({
      backend: "builtin",
    });

    expect(loadRuntimePluginRegistryHandleMock).toHaveBeenCalledWith({
      requiredPluginIds: ["openclaw-honcho"],
      loadOptions: {
        config: cfg,
        onlyPluginIds: ["openclaw-honcho"],
        workspaceDir: "/workspace/research",
      },
    });
  });

  it("uses the default agent when callers omit an agent id", async () => {
    const cfg = {
      plugins: { slots: { "memory.recall": "memory-core" } },
      agents: {
        list: [{ id: "research", plugins: { slots: { "memory.recall": "openclaw-honcho" } } }],
      },
    } as OpenClawConfig;
    const { registry, runtime } = createRegistry("openclaw-honcho");
    resolveDefaultAgentIdMock.mockReturnValue("research");
    loadRuntimePluginRegistryHandleMock.mockReturnValue(registry);

    await getActiveMemorySearchManager({ cfg });

    expect(resolveDefaultAgentIdMock).toHaveBeenCalledWith(cfg);
    expect(runtime.getMemorySearchManager).toHaveBeenCalledWith({
      cfg,
      agentId: "research",
      purpose: undefined,
    });
  });

  it("does not load when the selected recall slot is disabled or blocked", async () => {
    for (const cfg of [
      { plugins: { slots: { "memory.recall": "none" } } },
      { plugins: { enabled: false, slots: { "memory.recall": "memory-core" } } },
      { plugins: { deny: ["memory-core"], slots: { "memory.recall": "memory-core" } } },
      {
        plugins: {
          entries: { "memory-core": { enabled: false } },
          slots: { "memory.recall": "memory-core" },
        },
      },
    ] as OpenClawConfig[]) {
      await expect(getActiveMemorySearchManager({ cfg, agentId: "main" })).resolves.toEqual({
        manager: null,
        error: "memory plugin unavailable",
      });
    }

    expect(getLoadedRuntimePluginRegistryMock).not.toHaveBeenCalled();
    expect(loadRuntimePluginRegistryHandleMock).not.toHaveBeenCalled();
  });

  it("uses an already registered runtime for the selected plugin without loading", () => {
    const cfg = { plugins: { slots: { "memory.recall": "memory-core" } } } as OpenClawConfig;
    const runtime = createRuntime();
    getMemoryRuntimeForPluginMock.mockReturnValue(runtime);

    expect(resolveActiveMemoryBackendConfig({ cfg, agentId: "main" })).toEqual({
      backend: "builtin",
    });

    expect(getLoadedRuntimePluginRegistryMock).not.toHaveBeenCalled();
    expect(loadRuntimePluginRegistryHandleMock).not.toHaveBeenCalled();
  });

  it("closes all registered memory runtimes once without reloading", async () => {
    const sharedRuntime = createRuntime();
    const agentRuntime = createRuntime();
    getMemoryRuntimeMock.mockReturnValue(sharedRuntime);
    listMemoryRuntimeRegistrationsMock.mockReturnValue([
      { pluginId: "memory-core", runtime: sharedRuntime },
      { pluginId: "openclaw-honcho", runtime: agentRuntime },
      { pluginId: "memory-alias", runtime: agentRuntime },
    ]);

    await closeActiveMemorySearchManagers({} as OpenClawConfig);

    expect(sharedRuntime.closeAllMemorySearchManagers).toHaveBeenCalledTimes(1);
    expect(agentRuntime.closeAllMemorySearchManagers).toHaveBeenCalledTimes(1);
    expect(loadRuntimePluginRegistryHandleMock).not.toHaveBeenCalled();
  });

  it("delegates scoped cleanup to the selected loaded memory runtime", async () => {
    const cfg = { plugins: { slots: { "memory.recall": "memory-core" } } } as OpenClawConfig;
    const runtime = createRuntime();
    getMemoryRuntimeForPluginMock.mockReturnValue(runtime);

    await closeActiveMemorySearchManager({ cfg, agentId: "main" });

    expect(runtime.closeMemorySearchManager).toHaveBeenCalledWith({ cfg, agentId: "main" });
    expect(loadRuntimePluginRegistryHandleMock).not.toHaveBeenCalled();
  });
});
