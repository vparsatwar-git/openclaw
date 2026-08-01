// Owns atomic plugin registration process-global state.
import {
  listRegisteredCompactionProviders,
  restoreRegisteredCompactionProviders,
} from "./compaction-provider.js";
import {
  listRegisteredEmbeddingProviders,
  restoreRegisteredEmbeddingProviders,
} from "./embedding-providers.js";
import {
  listRegisteredMemoryEmbeddingProviders,
  restoreRegisteredMemoryEmbeddingProviders,
} from "./memory-embedding-providers.js";
import type { PluginRecord, PluginRegistry } from "./registry-types.js";

export type PluginProcessGlobalState = {
  compactionProviders: ReturnType<typeof listRegisteredCompactionProviders>;
  embeddingProviders: ReturnType<typeof listRegisteredEmbeddingProviders>;
  memoryEmbeddingProviders: ReturnType<typeof listRegisteredMemoryEmbeddingProviders>;
};

export function snapshotPluginProcessGlobalState(): PluginProcessGlobalState {
  return {
    compactionProviders: listRegisteredCompactionProviders(),
    embeddingProviders: listRegisteredEmbeddingProviders(),
    memoryEmbeddingProviders: listRegisteredMemoryEmbeddingProviders(),
  };
}

export function restorePluginProcessGlobalState(state: PluginProcessGlobalState): void {
  restoreRegisteredCompactionProviders(state.compactionProviders);
  restoreRegisteredEmbeddingProviders(state.embeddingProviders);
  restoreRegisteredMemoryEmbeddingProviders(state.memoryEmbeddingProviders);
}

/**
 * Shallow-clone a registration record so metadata mutations do not leak
 * through rollback, while preserving opaque plugin-owned instances
 * (providers, services, channels, harnesses, resolvers) by reference.
 */
function cloneRegistryEntry(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneRegistryEntry(item));
  }
  if (value instanceof Map) {
    return new Map([...value].map(([k, v]) => [k, cloneRegistryEntry(v)]));
  }
  if (value instanceof Date) {
    return new Date(value);
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const val = (value as Record<string, unknown>)[key];
    if (val instanceof Date) {
      cloned[key] = new Date(val);
    } else if (Array.isArray(val)) {
      cloned[key] = [...val];
    } else {
      cloned[key] = val;
    }
  }
  return cloned;
}

function snapshotPluginRegistry(registry: PluginRegistry): PluginRegistry {
  return Object.fromEntries(
    Object.entries(registry).map(([key, value]) => {
      if (Array.isArray(value)) {
        return [key, value.map((item) => cloneRegistryEntry(item))];
      }
      if (value instanceof Map) {
        return [key, new Map([...value].map(([k, v]) => [k, cloneRegistryEntry(v)]))];
      }
      if (value && typeof value === "object") {
        return [key, cloneRegistryEntry(value)];
      }
      return [key, value];
    }),
  ) as PluginRegistry;
}

function restorePluginRegistry(registry: PluginRegistry, snapshot: PluginRegistry): void {
  Object.assign(registry, snapshot);
}

type ActiveRecordSnapshot = Record<string, unknown>;

function snapshotActiveRecord(record: PluginRecord): ActiveRecordSnapshot {
  return cloneRegistryEntry(record) as ActiveRecordSnapshot;
}

function restoreActiveRecord(record: PluginRecord, snapshot: ActiveRecordSnapshot): void {
  for (const key of Object.keys(record)) {
    Reflect.deleteProperty(record, key);
  }
  Object.assign(record, snapshot);
}

type PluginRegistrationTransaction = {
  commit: (params: { activate: boolean }) => void;
  rollback: () => void;
};

export function createPluginRegistrationTransaction(params: {
  registry?: PluginRegistry;
  rollbackGlobalSideEffects?: () => void;
  activeRecord?: PluginRecord;
}): PluginRegistrationTransaction {
  const registrySnapshot = params.registry ? snapshotPluginRegistry(params.registry) : undefined;
  const processGlobalState = snapshotPluginProcessGlobalState();
  const activeRecordSnapshot = params.activeRecord
    ? snapshotActiveRecord(params.activeRecord)
    : null;
  let settled = false;

  const settle = (action: () => void): void => {
    if (settled) {
      return;
    }
    action();
    settled = true;
  };

  return {
    commit: ({ activate }) => {
      settle(() => {
        if (!activate) {
          restorePluginProcessGlobalState(processGlobalState);
        }
      });
    },
    rollback: () => {
      settle(() => {
        params.rollbackGlobalSideEffects?.();
        if (params.registry && registrySnapshot) {
          restorePluginRegistry(params.registry, registrySnapshot);
        }
        restorePluginProcessGlobalState(processGlobalState);
        if (activeRecordSnapshot && params.activeRecord) {
          restoreActiveRecord(params.activeRecord, activeRecordSnapshot);
        }
      });
    },
  };
}
