/**
 * Ensures agent-local models.json and the SQLite-backed plugin model catalog
 * match runtime config, discovered providers, auth-profile state, and
 * generated catalog ownership.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  getRuntimeConfig,
  getRuntimeConfigSourceSnapshot,
  projectConfigOntoRuntimeSourceSnapshot,
  type OpenClawConfig,
} from "../config/config.js";
import { createConfigRuntimeEnv } from "../config/env-vars.js";
import { hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import { privateFileStore } from "../infra/private-file-store.js";
import { resolveInstalledManifestRegistryIndexFingerprint } from "../plugins/manifest-registry-installed.js";
import {
  resolvePluginMetadataSnapshot,
  type PluginMetadataSnapshot,
} from "../plugins/plugin-metadata-snapshot.js";
import type { PreparedProviderStaticCatalog } from "../plugins/provider-discovery.js";
import {
  resolveAgentWorkspaceDir,
  resolveDefaultAgentDir,
  resolveDefaultAgentId,
} from "./agent-scope.js";
import { resolveAuthProfileDatabasePath } from "./auth-profiles/sqlite.js";
import {
  MODELS_JSON_STATE,
  type ModelsJsonReadyResult,
  type ModelsJsonReadyState,
} from "./models-config-state.js";
import { planOpenClawModelsJson } from "./models-config.plan.js";
import { repairPluginModelCatalogTransportMetadata } from "./plugin-model-catalog-repair.js";
import {
  decodePluginModelCatalogRelativePathPluginId,
  isGeneratedPluginModelCatalog,
  loadPersistedPluginModelCatalogs,
  loadPersistedPluginModelCatalogsReadOnly,
  replacePersistedPluginModelCatalogs,
  resolvePluginModelCatalogOwnerPluginId,
  type PersistedPluginModelCatalog,
} from "./plugin-model-catalog.js";

type PreparedOpenClawModelsJsonSource = ModelsJsonReadyResult & {
  fingerprint: string;
  workspaceDir?: string;
};

type EnsureOpenClawModelsJsonOptions = {
  env?: NodeJS.ProcessEnv;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "index" | "manifestRegistry" | "owners">;
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  workspaceDir?: string;
  providerDiscoveryProviderIds?: readonly string[];
  providerDiscoveryTimeoutMs?: number;
  providerDiscoveryEntriesOnly?: boolean;
};

type PlannedOpenClawModelsJsonSource = Readonly<{
  agentDir: string;
  modelsJsonContents: string | null;
  pluginCatalogs: readonly PersistedPluginModelCatalog[];
}>;

function listPreparedPluginModelCatalogs(agentDir: string) {
  const { catalogs, warnings } = loadPersistedPluginModelCatalogs(agentDir);
  if (warnings.length > 0) {
    throw new Error(
      `Cannot safely prepare provider models until legacy catalog migration succeeds: ${warnings.join("; ")}. Run openclaw doctor --fix.`,
    );
  }
  return catalogs;
}

async function readFileMtimeMs(pathname: string): Promise<number | null> {
  try {
    const stat = await fs.stat(pathname);
    return Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;
  } catch {
    return null;
  }
}

async function buildModelsJsonFingerprint(params: {
  config: OpenClawConfig;
  discoveryAuthConfig: OpenClawConfig;
  sourceConfigForSecrets: OpenClawConfig;
  agentDir: string;
  workspaceDir?: string;
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "index">;
  providerDiscoveryProviderIds?: readonly string[];
  providerDiscoveryTimeoutMs?: number;
  providerDiscoveryEntriesOnly?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const authProfilesSqlitePath = resolveAuthProfileDatabasePath(params.agentDir);
  const authProfilesMtimeMs = await readFileMtimeMs(authProfilesSqlitePath);
  const authProfilesWalMtimeMs = await readFileMtimeMs(`${authProfilesSqlitePath}-wal`);
  const modelsFileMtimeMs = await readFileMtimeMs(path.join(params.agentDir, "models.json"));
  const pluginCatalogFingerprint = createHash("sha256")
    .update(stableStringify(listPreparedPluginModelCatalogs(params.agentDir)))
    .digest("base64url");
  const targetDir = path.resolve(params.agentDir);
  const mainAgentDir = path.resolve(resolveDefaultAgentDir(params.config));
  const mainModelsFileMtimeMs =
    targetDir === mainAgentDir
      ? modelsFileMtimeMs
      : await readFileMtimeMs(path.join(mainAgentDir, "models.json"));
  const envShape = createConfigRuntimeEnv(params.config, params.env ?? {});
  const pluginMetadataSnapshotIndexFingerprint = params.pluginMetadataSnapshot
    ? resolveInstalledManifestRegistryIndexFingerprint(params.pluginMetadataSnapshot.index)
    : undefined;
  return stableStringify({
    config: params.config,
    discoveryAuthConfigHash: hashRuntimeConfigValue(params.discoveryAuthConfig),
    sourceConfigForSecrets: params.sourceConfigForSecrets,
    envShape: params.env ? hashRuntimeConfigValue(envShape) : envShape,
    authProfilesMtimeMs,
    authProfilesWalMtimeMs,
    modelsFileMtimeMs,
    pluginCatalogFingerprint,
    mainModelsFileMtimeMs,
    workspaceDir: params.workspaceDir,
    pluginMetadataSnapshotIndexFingerprint,
    providerDiscoveryProviderIds: params.providerDiscoveryProviderIds,
    providerDiscoveryTimeoutMs: params.providerDiscoveryTimeoutMs,
    providerDiscoveryEntriesOnly: params.providerDiscoveryEntriesOnly === true,
  });
}

function modelsJsonReadyCacheKey(targetPath: string, fingerprint: string): string {
  return `${targetPath}\0${fingerprint}`;
}

async function readExistingModelsFile(pathname: string): Promise<{
  raw: string;
  parsed: unknown;
}> {
  try {
    const raw = await privateFileStore(path.dirname(pathname)).readTextIfExists(
      path.basename(pathname),
    );
    if (raw === null) {
      return {
        raw: "",
        parsed: null,
      };
    }
    return {
      raw,
      parsed: JSON.parse(raw) as unknown,
    };
  } catch {
    return {
      raw: "",
      parsed: null,
    };
  }
}

/** Best-effort chmod for the user-visible generated models.json file. */
async function ensureModelsFileModeForModelsJson(pathname: string): Promise<void> {
  await fs.chmod(pathname, 0o600).catch(() => {
    // best-effort
  });
}

/** Atomic private-file-store write used by models.json generation. */
async function writeModelsFileAtomicForModelsJson(
  targetPath: string,
  contents: string,
): Promise<void> {
  await privateFileStore(path.dirname(targetPath)).writeText(path.basename(targetPath), contents);
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.modelsConfigTestApi")] = {
    ensureModelsFileModeForModelsJson,
    writeModelsFileAtomicForModelsJson,
  };
}

async function mergeGeneratedPluginCatalogProvidersIntoExistingParsed(params: {
  agentDir: string;
  existingParsed: unknown;
  pluginCatalogs?: readonly PersistedPluginModelCatalog[];
  pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "owners">;
}): Promise<unknown> {
  const root = isRecord(params.existingParsed) ? params.existingParsed : {};
  const providers = isRecord(root.providers) ? { ...root.providers } : {};
  let changed = false;
  const pluginCatalogs = params.pluginCatalogs ?? listPreparedPluginModelCatalogs(params.agentDir);
  for (const { pluginId: catalogPluginId, contents } of pluginCatalogs) {
    let catalog: unknown;
    try {
      catalog = JSON.parse(contents) as unknown;
    } catch {
      continue;
    }
    if (
      !isGeneratedPluginModelCatalog(catalog) ||
      !isRecord(catalog) ||
      !isRecord(catalog.providers)
    ) {
      continue;
    }
    for (const [providerId, provider] of Object.entries(catalog.providers)) {
      const currentOwnerPluginId = resolvePluginModelCatalogOwnerPluginId({
        providerId,
        pluginMetadataSnapshot: params.pluginMetadataSnapshot,
      });
      if (currentOwnerPluginId !== catalogPluginId) {
        continue;
      }
      providers[providerId] = provider;
      changed = true;
    }
  }
  if (!changed) {
    return params.existingParsed;
  }
  return { ...root, providers };
}

function materializePlannedPluginCatalogs(
  pluginCatalogWrites: Readonly<Record<string, string>>,
): PersistedPluginModelCatalog[] {
  return Object.entries(pluginCatalogWrites)
    .map(([relativePath, contents]) => {
      const pluginId = decodePluginModelCatalogRelativePathPluginId(relativePath);
      if (!pluginId) {
        throw new Error(`Invalid generated plugin model catalog key: ${relativePath}`);
      }
      return {
        pluginId,
        contents: repairPluginModelCatalogTransportMetadata(contents).contents,
      };
    })
    .toSorted((left, right) => left.pluginId.localeCompare(right.pluginId));
}

function writePluginCatalogsForModelsJson(params: {
  agentDir: string;
  pluginCatalogWrites?: Record<string, string>;
}): boolean {
  if (!params.pluginCatalogWrites) {
    return false;
  }
  return replacePersistedPluginModelCatalogs({
    agentDir: params.agentDir,
    pluginCatalogWrites: params.pluginCatalogWrites,
  });
}

function hasErrorCode(error: unknown, expectedCode: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    String(error.code) === expectedCode
  );
}

function isLinkUnavailableError(error: unknown): boolean {
  return (
    hasErrorCode(error, "EPERM") ||
    hasErrorCode(error, "ENOTSUP") ||
    hasErrorCode(error, "EOPNOTSUPP") ||
    hasErrorCode(error, "EXDEV")
  );
}

async function writeModelsFileAtomicIfMissing(
  targetPath: string,
  contents: string,
): Promise<boolean> {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tempPath, contents, { mode: 0o600 });
  try {
    try {
      // link() creates targetPath atomically and never overwrites an existing file.
      await fs.link(tempPath, targetPath);
      return true;
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) {
        return false;
      }
      if (!isLinkUnavailableError(error)) {
        throw error;
      }
      try {
        await fs.writeFile(targetPath, contents, { mode: 0o600, flag: "wx" });
        return true;
      } catch (writeError) {
        if (hasErrorCode(writeError, "EEXIST")) {
          return false;
        }
        throw writeError;
      }
    }
  } finally {
    await fs.unlink(tempPath).catch(() => {
      // best-effort cleanup
    });
  }
}

const INHERITED_MODELS_JSON_PROVIDER_CREDENTIAL_FIELDS = new Set([
  "apiKey",
  "headers",
  "keyRef",
  "proxy",
  "request",
  "tls",
  "tlsOptions",
  "tokenRef",
]);

const INHERITED_MODELS_JSON_MODEL_CREDENTIAL_FIELDS = new Set(["headers", "request"]);

function sanitizeInheritedModelDefinition(model: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(model)) {
    if (INHERITED_MODELS_JSON_MODEL_CREDENTIAL_FIELDS.has(key)) {
      continue;
    }
    sanitized[key] = value;
  }
  return sanitized;
}

function sanitizeInheritedProviderConfig(
  provider: Record<string, unknown>,
): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(provider)) {
    if (INHERITED_MODELS_JSON_PROVIDER_CREDENTIAL_FIELDS.has(key)) {
      continue;
    }
    sanitized[key] =
      key === "models" && Array.isArray(value)
        ? value.map((model) => (isRecord(model) ? sanitizeInheritedModelDefinition(model) : model))
        : value;
  }
  return sanitized;
}

function serializeSanitizedInheritedModelsJson(sourceRaw: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceRaw) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.providers)) {
    return null;
  }
  const providers: Record<string, unknown> = {};
  for (const [providerId, provider] of Object.entries(parsed.providers)) {
    providers[providerId] = isRecord(provider)
      ? sanitizeInheritedProviderConfig(provider)
      : provider;
  }
  return `${JSON.stringify({ ...parsed, providers }, null, 2)}\n`;
}

async function inheritModelsJsonFromMainAgent(params: {
  config: OpenClawConfig;
  agentDir: string;
  targetPath: string;
}): Promise<boolean> {
  const targetDir = path.resolve(params.agentDir);
  const mainAgentDir = path.resolve(resolveDefaultAgentDir(params.config));
  if (targetDir === mainAgentDir) {
    return false;
  }

  const targetStore = privateFileStore(path.dirname(params.targetPath));
  const existingRaw = await targetStore.readTextIfExists(path.basename(params.targetPath));
  if (existingRaw !== null) {
    return false;
  }

  const sourcePath = path.join(mainAgentDir, "models.json");
  const sourceRaw = await privateFileStore(path.dirname(sourcePath)).readTextIfExists(
    path.basename(sourcePath),
  );
  if (!sourceRaw?.trim()) {
    return false;
  }
  const sanitizedSource = serializeSanitizedInheritedModelsJson(sourceRaw);
  if (!sanitizedSource) {
    return false;
  }

  await fs.mkdir(params.agentDir, { recursive: true, mode: 0o700 });
  const wrote = await writeModelsFileAtomicIfMissing(params.targetPath, sanitizedSource);
  if (!wrote) {
    return false;
  }
  await ensureModelsFileModeForModelsJson(params.targetPath);
  return true;
}

function resolveModelsConfigInput(config?: OpenClawConfig): {
  config: OpenClawConfig;
  discoveryAuthConfig: OpenClawConfig;
  sourceConfigForSecrets: OpenClawConfig;
} {
  const runtimeSource = getRuntimeConfigSourceSnapshot();
  if (!config) {
    const loaded = getRuntimeConfig();
    return {
      config: runtimeSource ?? loaded,
      discoveryAuthConfig: loaded,
      sourceConfigForSecrets: runtimeSource ?? loaded,
    };
  }
  if (!runtimeSource) {
    return {
      config,
      discoveryAuthConfig: config,
      sourceConfigForSecrets: config,
    };
  }
  const projected = projectConfigOntoRuntimeSourceSnapshot(config);
  return {
    config: projected,
    discoveryAuthConfig: config,
    // If projection is skipped (for example incompatible top-level shape),
    // keep managed secret persistence anchored to the active source snapshot.
    sourceConfigForSecrets: projected === config ? runtimeSource : projected,
  };
}

/** Builds the canonical source freshness fingerprint for generated model catalogs. */
async function buildModelsJsonSourceFingerprint(
  config?: OpenClawConfig,
  agentDirOverride?: string,
  options: {
    env?: NodeJS.ProcessEnv;
    pluginMetadataSnapshot?: Pick<PluginMetadataSnapshot, "index" | "manifestRegistry" | "owners">;
    workspaceDir?: string;
    providerDiscoveryProviderIds?: readonly string[];
    providerDiscoveryTimeoutMs?: number;
    providerDiscoveryEntriesOnly?: boolean;
  } = {},
): Promise<{ agentDir: string; fingerprint: string; workspaceDir?: string }> {
  const resolved = resolveModelsConfigInput(config);
  const cfg = resolved.config;
  const workspaceDir =
    options.workspaceDir ??
    (agentDirOverride?.trim()
      ? undefined
      : resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg)));
  const providerScopedDiscovery = Boolean(options.providerDiscoveryProviderIds?.length);
  const pluginMetadataSnapshot =
    options.pluginMetadataSnapshot ??
    resolvePluginMetadataSnapshot({
      config: cfg,
      env: createConfigRuntimeEnv(cfg, options.env),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(providerScopedDiscovery ? { preferPersisted: false } : {}),
    });
  const agentDir = agentDirOverride?.trim() ? agentDirOverride.trim() : resolveDefaultAgentDir(cfg);
  const fingerprint = await buildModelsJsonFingerprint({
    config: cfg,
    discoveryAuthConfig: resolved.discoveryAuthConfig,
    sourceConfigForSecrets: resolved.sourceConfigForSecrets,
    agentDir,
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
    ...(options.env ? { env: options.env } : {}),
    ...(options.providerDiscoveryProviderIds
      ? { providerDiscoveryProviderIds: options.providerDiscoveryProviderIds }
      : {}),
    ...(options.providerDiscoveryTimeoutMs !== undefined
      ? { providerDiscoveryTimeoutMs: options.providerDiscoveryTimeoutMs }
      : {}),
    ...(options.providerDiscoveryEntriesOnly === true
      ? { providerDiscoveryEntriesOnly: true }
      : {}),
  });
  return {
    agentDir,
    fingerprint,
    ...(workspaceDir ? { workspaceDir } : {}),
  };
}

async function withModelsJsonWriteLock<T>(targetPath: string, run: () => Promise<T>): Promise<T> {
  return await MODELS_JSON_STATE.writeQueue.enqueue(targetPath, run);
}

/** Ensures models.json and the agent SQLite catalog cache are current. */
async function prepareOpenClawModelsJsonSource(
  config?: OpenClawConfig,
  agentDirOverride?: string,
  options: EnsureOpenClawModelsJsonOptions = {},
): Promise<PreparedOpenClawModelsJsonSource> {
  const resolved = resolveModelsConfigInput(config);
  const cfg = resolved.config;
  const sourceFingerprint = await buildModelsJsonSourceFingerprint(
    config,
    agentDirOverride,
    options,
  );
  const workspaceDir = sourceFingerprint.workspaceDir;
  const pluginMetadataSnapshot =
    options.pluginMetadataSnapshot ??
    resolvePluginMetadataSnapshot({
      config: cfg,
      env: createConfigRuntimeEnv(cfg, options.env),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(options.providerDiscoveryProviderIds?.length ? { preferPersisted: false } : {}),
    });
  const agentDir = sourceFingerprint.agentDir;
  const targetPath = path.join(agentDir, "models.json");
  const fingerprint = sourceFingerprint.fingerprint;
  const cacheKey = modelsJsonReadyCacheKey(targetPath, fingerprint);
  const cached = MODELS_JSON_STATE.readyCache.get(cacheKey);
  if (cached) {
    const settled = await cached;
    await ensureModelsFileModeForModelsJson(targetPath);
    return {
      ...settled.result,
      fingerprint: settled.fingerprint,
      ...(workspaceDir ? { workspaceDir } : {}),
    };
  }

  const pending: Promise<ModelsJsonReadyState> = withModelsJsonWriteLock(targetPath, async () => {
    // Ensure config env vars (e.g. AWS_PROFILE, AWS_ACCESS_KEY_ID) are
    // are available to provider discovery without mutating process.env.
    const env = createConfigRuntimeEnv(cfg, options.env);
    const existingModelsFile = await readExistingModelsFile(targetPath);
    const existingParsedForMerge = await mergeGeneratedPluginCatalogProvidersIntoExistingParsed({
      agentDir,
      existingParsed: existingModelsFile.parsed,
      ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
    });
    const plan = await planOpenClawModelsJson({
      cfg,
      discoveryAuthConfig: resolved.discoveryAuthConfig,
      sourceConfigForSecrets: resolved.sourceConfigForSecrets,
      agentDir,
      env,
      ...(workspaceDir ? { workspaceDir } : {}),
      existingRaw: existingModelsFile.raw,
      existingParsed: existingParsedForMerge,
      ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
      ...(options.preparedStaticProviderCatalog
        ? { preparedStaticProviderCatalog: options.preparedStaticProviderCatalog }
        : {}),
      ...(options.providerDiscoveryProviderIds
        ? { providerDiscoveryProviderIds: options.providerDiscoveryProviderIds }
        : {}),
      ...(options.providerDiscoveryTimeoutMs !== undefined
        ? { providerDiscoveryTimeoutMs: options.providerDiscoveryTimeoutMs }
        : {}),
      ...(options.providerDiscoveryEntriesOnly === true
        ? { providerDiscoveryEntriesOnly: true }
        : {}),
    });

    if (plan.action === "skip") {
      const wrotePluginCatalog = writePluginCatalogsForModelsJson({
        agentDir,
        pluginCatalogWrites: plan.pluginCatalogWrites,
      });
      const inherited = await inheritModelsJsonFromMainAgent({
        config: cfg,
        agentDir,
        targetPath,
      });
      return { fingerprint, result: { agentDir, wrote: wrotePluginCatalog || inherited } };
    }

    if (plan.action === "noop") {
      const wrotePluginCatalog = writePluginCatalogsForModelsJson({
        agentDir,
        pluginCatalogWrites: plan.pluginCatalogWrites,
      });
      await ensureModelsFileModeForModelsJson(targetPath);
      return { fingerprint, result: { agentDir, wrote: wrotePluginCatalog } };
    }

    await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
    const existingRoot = existingModelsFile.raw;
    const wroteRoot = existingRoot !== plan.contents;
    if (wroteRoot) {
      await writeModelsFileAtomicForModelsJson(targetPath, plan.contents);
    }
    await ensureModelsFileModeForModelsJson(targetPath);
    const wrotePluginCatalog = writePluginCatalogsForModelsJson({
      agentDir,
      pluginCatalogWrites: plan.pluginCatalogWrites,
    });
    return { fingerprint, result: { agentDir, wrote: wroteRoot || wrotePluginCatalog } };
  });
  MODELS_JSON_STATE.readyCache.set(cacheKey, pending);
  try {
    const settled = await pending;
    const refreshedFingerprint = await buildModelsJsonFingerprint({
      config: cfg,
      discoveryAuthConfig: resolved.discoveryAuthConfig,
      sourceConfigForSecrets: resolved.sourceConfigForSecrets,
      agentDir,
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.providerDiscoveryProviderIds
        ? { providerDiscoveryProviderIds: options.providerDiscoveryProviderIds }
        : {}),
      ...(options.providerDiscoveryTimeoutMs !== undefined
        ? { providerDiscoveryTimeoutMs: options.providerDiscoveryTimeoutMs }
        : {}),
      ...(options.providerDiscoveryEntriesOnly === true
        ? { providerDiscoveryEntriesOnly: true }
        : {}),
    });
    const refreshedCacheKey = modelsJsonReadyCacheKey(targetPath, refreshedFingerprint);
    if (refreshedCacheKey !== cacheKey) {
      MODELS_JSON_STATE.readyCache.delete(cacheKey);
      MODELS_JSON_STATE.readyCache.set(
        refreshedCacheKey,
        Promise.resolve({ fingerprint: refreshedFingerprint, result: settled.result }),
      );
    }
    return {
      ...settled.result,
      fingerprint: refreshedFingerprint,
      ...(workspaceDir ? { workspaceDir } : {}),
    };
  } catch (error) {
    if (MODELS_JSON_STATE.readyCache.get(cacheKey) === pending) {
      MODELS_JSON_STATE.readyCache.delete(cacheKey);
    }
    throw error;
  }
}

/**
 * Plans the complete root/plugin catalog generation without mutating agent-owned state.
 * Control-plane inventory reads use this when their lifecycle generation may be superseded.
 */
export async function planOpenClawModelsJsonSource(
  config?: OpenClawConfig,
  agentDirOverride?: string,
  options: EnsureOpenClawModelsJsonOptions = {},
): Promise<PlannedOpenClawModelsJsonSource> {
  const resolved = resolveModelsConfigInput(config);
  const cfg = resolved.config;
  const workspaceDir =
    options.workspaceDir ??
    (agentDirOverride?.trim()
      ? undefined
      : resolveAgentWorkspaceDir(cfg, resolveDefaultAgentId(cfg)));
  const providerScopedDiscovery = Boolean(options.providerDiscoveryProviderIds?.length);
  const pluginMetadataSnapshot =
    options.pluginMetadataSnapshot ??
    resolvePluginMetadataSnapshot({
      config: cfg,
      env: createConfigRuntimeEnv(cfg, options.env),
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(providerScopedDiscovery ? { preferPersisted: false } : {}),
    });
  const agentDir = agentDirOverride?.trim() ? agentDirOverride.trim() : resolveDefaultAgentDir(cfg);
  const existingModelsFile = await readExistingModelsFile(path.join(agentDir, "models.json"));
  const existingPluginCatalogs = loadPersistedPluginModelCatalogsReadOnly(agentDir);
  const existingParsedForMerge = await mergeGeneratedPluginCatalogProvidersIntoExistingParsed({
    agentDir,
    existingParsed: existingModelsFile.parsed,
    pluginCatalogs: existingPluginCatalogs,
    ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
  });
  const env = createConfigRuntimeEnv(cfg, options.env);
  const plan = await planOpenClawModelsJson({
    cfg,
    discoveryAuthConfig: resolved.discoveryAuthConfig,
    sourceConfigForSecrets: resolved.sourceConfigForSecrets,
    agentDir,
    env,
    ...(workspaceDir ? { workspaceDir } : {}),
    existingRaw: existingModelsFile.raw,
    existingParsed: existingParsedForMerge,
    ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
    ...(options.preparedStaticProviderCatalog
      ? { preparedStaticProviderCatalog: options.preparedStaticProviderCatalog }
      : {}),
    ...(options.providerDiscoveryProviderIds
      ? { providerDiscoveryProviderIds: options.providerDiscoveryProviderIds }
      : {}),
    ...(options.providerDiscoveryTimeoutMs !== undefined
      ? { providerDiscoveryTimeoutMs: options.providerDiscoveryTimeoutMs }
      : {}),
    ...(options.providerDiscoveryEntriesOnly === true
      ? { providerDiscoveryEntriesOnly: true }
      : {}),
  });
  return {
    agentDir,
    modelsJsonContents: plan.action === "write" ? plan.contents : existingModelsFile.raw || null,
    // Planned writes share the writer's complete-replacement contract, including intentional
    // stale-catalog deletion. Only a non-authoritative plan omits this field.
    pluginCatalogs:
      plan.pluginCatalogWrites === undefined
        ? existingPluginCatalogs
        : materializePlannedPluginCatalogs(plan.pluginCatalogWrites),
  };
}

/** Ensures models.json and the agent SQLite catalog cache are current. */
export async function ensureOpenClawModelsJson(
  config?: OpenClawConfig,
  agentDirOverride?: string,
  options: EnsureOpenClawModelsJsonOptions = {},
): Promise<ModelsJsonReadyResult> {
  const prepared = await prepareOpenClawModelsJsonSource(config, agentDirOverride, options);
  return { agentDir: prepared.agentDir, wrote: prepared.wrote };
}
