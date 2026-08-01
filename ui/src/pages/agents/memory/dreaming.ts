import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { t } from "../../../i18n/index.ts";
import { copyToClipboard } from "../../../lib/clipboard.ts";
import { isGatewayMethodAdvertised } from "../../../lib/gateway-methods.ts";
import { isPluginEnabledInConfigSnapshot } from "../../../lib/plugin-activation.ts";
import {
  buildSelectedAgentPayload,
  buildSelectedAgentPayloadForAgentId,
  normalizeDreamingStatus,
  normalizeTrimmedString,
  normalizeWikiImportInsights,
  normalizeWikiOverview,
  resolveConfiguredDreamingFromStatus,
  resolveSelectedAgentId,
} from "./dreaming-normalization.ts";
import type {
  DoctorMemoryDreamActionPayload,
  DoctorMemoryDreamDiaryPayload,
  DoctorMemoryStatusPayload,
  DreamingConfigCapability,
  DreamingConfigPathSupport,
  DreamingState,
  WikiImportInsightsPayload,
  WikiOverviewPayload,
} from "./dreaming-types.ts";
export {
  resolveConfiguredDreaming,
  resolveConfiguredDreamingFromConfig,
} from "./dreaming-normalization.ts";
export type {
  DreamingConfigPathSupport,
  DreamingEntry,
  DreamingState,
  WikiImportInsights,
  WikiOverview,
} from "./dreaming-types.ts";

const DEFAULT_DREAM_DIARY_PATH = "DREAMS.md";
const MEMORY_WIKI_PLUGIN_ID = "memory-wiki";

export function createDreamingState(
  initial: Partial<
    Pick<
      DreamingState,
      "client" | "connected" | "hello" | "configSnapshot" | "applySessionKey" | "selectedAgentId"
    >
  > = {},
): DreamingState {
  return {
    client: initial.client ?? null,
    connected: initial.connected ?? false,
    hello: initial.hello ?? null,
    configSnapshot: initial.configSnapshot ?? null,
    applySessionKey: initial.applySessionKey ?? "main",
    selectedAgentId: initial.selectedAgentId ?? null,
    dreamingStatusLoading: false,
    dreamingStatusError: null,
    dreamingStatus: null,
    dreamingModeSaving: false,
    dreamDiaryLoading: false,
    dreamDiaryActionLoading: false,
    dreamDiaryActionMessage: null,
    dreamDiaryActionArchivePath: null,
    dreamDiaryError: null,
    dreamDiaryPath: null,
    dreamDiaryContent: null,
    wikiImportInsightsLoading: false,
    wikiImportInsightsError: null,
    wikiImportInsights: null,
    wikiOverviewLoading: false,
    wikiOverviewError: null,
    wikiOverview: null,
    lastError: null,
  };
}

function confirmDreamingAction(message: string): boolean {
  if (typeof globalThis.confirm !== "function") {
    return true;
  }
  return globalThis.confirm(message);
}

function isMemoryWikiEnabled(state: DreamingState): boolean {
  return isPluginEnabledInConfigSnapshot(state.configSnapshot, MEMORY_WIKI_PLUGIN_ID, {
    enabledByDefault: false,
  });
}

function canCallMemoryWikiMethod(state: DreamingState, method: string): boolean {
  const available = isGatewayMethodAdvertised(state, method);
  if (available !== null) {
    return available;
  }
  return isMemoryWikiEnabled(state);
}

function buildDreamDiaryActionSuccessMessage(
  method:
    | "doctor.memory.backfillDreamDiary"
    | "doctor.memory.resetDreamDiary"
    | "doctor.memory.resetGroundedShortTerm"
    | "doctor.memory.repairDreamingArtifacts"
    | "doctor.memory.dedupeDreamDiary",
  payload: DoctorMemoryDreamActionPayload | undefined,
): string {
  switch (method) {
    case "doctor.memory.dedupeDreamDiary": {
      const removed =
        typeof payload?.dedupedEntries === "number"
          ? payload.dedupedEntries
          : typeof payload?.removedEntries === "number"
            ? payload.removedEntries
            : 0;
      const kept = typeof payload?.keptEntries === "number" ? payload.keptEntries : undefined;
      if (kept !== undefined) {
        return removed === 1
          ? t("dreaming.actions.dedupeRemovedOneAndKept", {
              removed: String(removed),
              kept: String(kept),
            })
          : t("dreaming.actions.dedupeRemovedManyAndKept", {
              removed: String(removed),
              kept: String(kept),
            });
      }
      return removed === 1
        ? t("dreaming.actions.dedupeRemovedOne", { removed: String(removed) })
        : t("dreaming.actions.dedupeRemovedMany", { removed: String(removed) });
    }
    case "doctor.memory.repairDreamingArtifacts": {
      const actions: string[] = [];
      const archiveDir = normalizeTrimmedString(payload?.archiveDir);
      if (payload?.archivedSessionCorpus === true) {
        actions.push(t("dreaming.actions.repairArchivedThreadCorpus"));
      }
      if (payload?.archivedSessionIngestion === true) {
        actions.push(t("dreaming.actions.repairArchivedIngestionState"));
      }
      if (payload?.archivedDreamsDiary === true) {
        actions.push(t("dreaming.actions.repairArchivedDreamDiary"));
      }
      if (actions.length === 0) {
        return t("dreaming.actions.repairNoChanges");
      }
      return archiveDir
        ? t("dreaming.actions.repairCompleteWithArchive", {
            actions: actions.join(", "),
            archiveDir,
          })
        : t("dreaming.actions.repairComplete", { actions: actions.join(", ") });
    }
    case "doctor.memory.backfillDreamDiary":
      return t("dreaming.actions.backfillComplete", {
        count: String(typeof payload?.written === "number" ? payload.written : 0),
      });
    case "doctor.memory.resetDreamDiary":
      return t("dreaming.actions.resetDiaryComplete", {
        count: String(typeof payload?.removedEntries === "number" ? payload.removedEntries : 0),
      });
    case "doctor.memory.resetGroundedShortTerm":
      return t("dreaming.actions.clearReplayedComplete", {
        count: String(
          typeof payload?.removedShortTermEntries === "number"
            ? payload.removedShortTermEntries
            : 0,
        ),
      });
  }
  return t("dreaming.actions.complete");
}

export async function loadDreamingStatus(state: DreamingState): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const agentId = resolveSelectedAgentId(state);
  if (state.dreamingStatusLoading && state.dreamingStatusRequestAgentId === agentId) {
    return;
  }
  if (state.dreamingStatusAgentId !== agentId) {
    state.dreamingStatus = null;
  }
  const requestGeneration = (state.dreamingStatusRequestGeneration ?? 0) + 1;
  state.dreamingStatusRequestGeneration = requestGeneration;
  state.dreamingStatusActiveRequestGeneration = requestGeneration;
  state.dreamingStatusRequestAgentId = agentId;
  state.dreamingStatusLoading = true;
  state.dreamingStatusError = null;
  try {
    const payload = await state.client.request<DoctorMemoryStatusPayload>(
      "doctor.memory.status",
      buildSelectedAgentPayloadForAgentId(agentId),
    );
    if (
      state.dreamingStatusActiveRequestGeneration !== requestGeneration ||
      state.dreamingStatusRequestAgentId !== agentId ||
      resolveSelectedAgentId(state) !== agentId
    ) {
      return;
    }
    state.dreamingStatus = normalizeDreamingStatus(payload?.dreaming);
    state.dreamingStatusAgentId = agentId;
  } catch (err) {
    if (
      state.dreamingStatusActiveRequestGeneration === requestGeneration &&
      state.dreamingStatusRequestAgentId === agentId &&
      resolveSelectedAgentId(state) === agentId
    ) {
      state.dreamingStatusError = String(err);
    }
  } finally {
    if (state.dreamingStatusActiveRequestGeneration === requestGeneration) {
      state.dreamingStatusLoading = false;
      state.dreamingStatusRequestAgentId = null;
      state.dreamingStatusActiveRequestGeneration = null;
    }
  }
}

export async function loadDreamDiary(state: DreamingState): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const agentId = resolveSelectedAgentId(state);
  if (state.dreamDiaryLoading && state.dreamDiaryRequestAgentId === agentId) {
    return;
  }
  if (state.dreamDiaryAgentId !== agentId) {
    state.dreamDiaryPath = null;
    state.dreamDiaryContent = null;
  }
  const requestGeneration = (state.dreamDiaryRequestGeneration ?? 0) + 1;
  state.dreamDiaryRequestGeneration = requestGeneration;
  state.dreamDiaryActiveRequestGeneration = requestGeneration;
  state.dreamDiaryRequestAgentId = agentId;
  state.dreamDiaryLoading = true;
  state.dreamDiaryError = null;
  try {
    const payload = await state.client.request<DoctorMemoryDreamDiaryPayload>(
      "doctor.memory.dreamDiary",
      buildSelectedAgentPayloadForAgentId(agentId),
    );
    if (
      state.dreamDiaryActiveRequestGeneration !== requestGeneration ||
      state.dreamDiaryRequestAgentId !== agentId ||
      resolveSelectedAgentId(state) !== agentId
    ) {
      return;
    }
    const path = normalizeTrimmedString(payload?.path) ?? DEFAULT_DREAM_DIARY_PATH;
    const found = payload?.found === true;
    if (found) {
      state.dreamDiaryPath = path;
      state.dreamDiaryContent = typeof payload?.content === "string" ? payload.content : "";
    } else {
      state.dreamDiaryPath = path;
      state.dreamDiaryContent = null;
    }
    state.dreamDiaryAgentId = agentId;
  } catch (err) {
    if (
      state.dreamDiaryActiveRequestGeneration === requestGeneration &&
      state.dreamDiaryRequestAgentId === agentId &&
      resolveSelectedAgentId(state) === agentId
    ) {
      state.dreamDiaryError = String(err);
    }
  } finally {
    if (state.dreamDiaryActiveRequestGeneration === requestGeneration) {
      state.dreamDiaryLoading = false;
      state.dreamDiaryRequestAgentId = null;
      state.dreamDiaryActiveRequestGeneration = null;
    }
  }
}

export async function loadWikiImportInsights(state: DreamingState): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const agentId = resolveSelectedAgentId(state);
  if (state.wikiImportInsightsAgentId !== agentId) {
    state.wikiImportInsights = null;
  }
  if (!canCallMemoryWikiMethod(state, "wiki.importInsights")) {
    state.wikiImportInsightsActiveRequestGeneration = null;
    state.wikiImportInsightsRequestGeneration =
      (state.wikiImportInsightsRequestGeneration ?? 0) + 1;
    state.wikiImportInsightsRequestAgentId = null;
    state.wikiImportInsightsLoading = false;
    state.wikiImportInsights = null;
    state.wikiImportInsightsError = null;
    return;
  }
  if (state.wikiImportInsightsLoading && state.wikiImportInsightsRequestAgentId === agentId) {
    return;
  }
  const requestGeneration = (state.wikiImportInsightsRequestGeneration ?? 0) + 1;
  state.wikiImportInsightsRequestGeneration = requestGeneration;
  state.wikiImportInsightsActiveRequestGeneration = requestGeneration;
  state.wikiImportInsightsRequestAgentId = agentId;
  state.wikiImportInsightsLoading = true;
  state.wikiImportInsightsError = null;
  try {
    const payload = await state.client.request<WikiImportInsightsPayload>(
      "wiki.importInsights",
      buildSelectedAgentPayloadForAgentId(agentId),
    );
    if (
      state.wikiImportInsightsRequestGeneration !== requestGeneration ||
      state.wikiImportInsightsActiveRequestGeneration !== requestGeneration ||
      state.wikiImportInsightsRequestAgentId !== agentId ||
      resolveSelectedAgentId(state) !== agentId
    ) {
      return;
    }
    state.wikiImportInsights = normalizeWikiImportInsights(payload);
    state.wikiImportInsightsAgentId = agentId;
  } catch (err) {
    if (
      state.wikiImportInsightsRequestGeneration === requestGeneration &&
      state.wikiImportInsightsActiveRequestGeneration === requestGeneration &&
      state.wikiImportInsightsRequestAgentId === agentId &&
      resolveSelectedAgentId(state) === agentId
    ) {
      state.wikiImportInsightsError = String(err);
    }
  } finally {
    if (state.wikiImportInsightsActiveRequestGeneration === requestGeneration) {
      state.wikiImportInsightsLoading = false;
      state.wikiImportInsightsRequestAgentId = null;
      state.wikiImportInsightsActiveRequestGeneration = null;
    }
  }
}

export async function loadWikiOverview(state: DreamingState): Promise<void> {
  if (!state.client || !state.connected) {
    return;
  }
  const agentId = resolveSelectedAgentId(state);
  if (state.wikiOverviewAgentId !== agentId) {
    state.wikiOverview = null;
  }
  if (!canCallMemoryWikiMethod(state, "wiki.overview")) {
    state.wikiOverviewActiveRequestGeneration = null;
    state.wikiOverviewRequestGeneration = (state.wikiOverviewRequestGeneration ?? 0) + 1;
    state.wikiOverviewRequestAgentId = null;
    state.wikiOverviewLoading = false;
    state.wikiOverview = null;
    state.wikiOverviewError = null;
    return;
  }
  if (state.wikiOverviewLoading && state.wikiOverviewRequestAgentId === agentId) {
    return;
  }
  const requestGeneration = (state.wikiOverviewRequestGeneration ?? 0) + 1;
  state.wikiOverviewRequestGeneration = requestGeneration;
  state.wikiOverviewActiveRequestGeneration = requestGeneration;
  state.wikiOverviewRequestAgentId = agentId;
  state.wikiOverviewLoading = true;
  state.wikiOverviewError = null;
  try {
    const payload = await state.client.request<WikiOverviewPayload>(
      "wiki.overview",
      buildSelectedAgentPayloadForAgentId(agentId),
    );
    if (
      state.wikiOverviewRequestGeneration !== requestGeneration ||
      state.wikiOverviewActiveRequestGeneration !== requestGeneration ||
      state.wikiOverviewRequestAgentId !== agentId ||
      resolveSelectedAgentId(state) !== agentId
    ) {
      return;
    }
    state.wikiOverview = normalizeWikiOverview(payload);
    state.wikiOverviewAgentId = agentId;
  } catch (err) {
    if (
      state.wikiOverviewRequestGeneration === requestGeneration &&
      state.wikiOverviewActiveRequestGeneration === requestGeneration &&
      state.wikiOverviewRequestAgentId === agentId &&
      resolveSelectedAgentId(state) === agentId
    ) {
      state.wikiOverviewError = String(err);
    }
  } finally {
    if (state.wikiOverviewActiveRequestGeneration === requestGeneration) {
      state.wikiOverviewLoading = false;
      state.wikiOverviewRequestAgentId = null;
      state.wikiOverviewActiveRequestGeneration = null;
    }
  }
}

async function runDreamDiaryAction(
  state: DreamingState,
  method:
    | "doctor.memory.backfillDreamDiary"
    | "doctor.memory.resetDreamDiary"
    | "doctor.memory.resetGroundedShortTerm"
    | "doctor.memory.repairDreamingArtifacts"
    | "doctor.memory.dedupeDreamDiary",
  options?: {
    reloadDiary?: boolean;
  },
): Promise<boolean> {
  if (!state.client || !state.connected || state.dreamDiaryActionLoading) {
    return false;
  }
  if (
    method === "doctor.memory.repairDreamingArtifacts" &&
    !confirmDreamingAction(t("dreaming.actions.confirmRepair"))
  ) {
    return false;
  }
  if (
    method === "doctor.memory.dedupeDreamDiary" &&
    !confirmDreamingAction(t("dreaming.actions.confirmDedupe"))
  ) {
    return false;
  }
  state.dreamDiaryActionLoading = true;
  state.dreamingStatusError = null;
  state.dreamDiaryError = null;
  state.dreamDiaryActionMessage = null;
  state.dreamDiaryActionArchivePath = null;
  try {
    const payload = await state.client.request<DoctorMemoryDreamActionPayload>(
      method,
      buildSelectedAgentPayload(state),
    );
    if (options?.reloadDiary !== false) {
      await loadDreamDiary(state);
    }
    await loadDreamingStatus(state);
    state.dreamDiaryActionArchivePath =
      method === "doctor.memory.repairDreamingArtifacts"
        ? (normalizeTrimmedString(payload?.archiveDir) ?? null)
        : null;
    state.dreamDiaryActionMessage = {
      kind: "success",
      text: buildDreamDiaryActionSuccessMessage(method, payload),
    };
    return true;
  } catch (err) {
    const message = String(err);
    state.dreamingStatusError = message;
    state.lastError = message;
    state.dreamDiaryActionArchivePath = null;
    state.dreamDiaryActionMessage = { kind: "error", text: message };
    return false;
  } finally {
    state.dreamDiaryActionLoading = false;
  }
}

export async function backfillDreamDiary(state: DreamingState): Promise<boolean> {
  return runDreamDiaryAction(state, "doctor.memory.backfillDreamDiary");
}

export async function resetDreamDiary(state: DreamingState): Promise<boolean> {
  return runDreamDiaryAction(state, "doctor.memory.resetDreamDiary");
}

export async function resetGroundedShortTerm(state: DreamingState): Promise<boolean> {
  return runDreamDiaryAction(state, "doctor.memory.resetGroundedShortTerm", {
    reloadDiary: false,
  });
}

export async function repairDreamingArtifacts(state: DreamingState): Promise<boolean> {
  return runDreamDiaryAction(state, "doctor.memory.repairDreamingArtifacts", {
    reloadDiary: false,
  });
}

export async function copyDreamingArchivePath(state: DreamingState): Promise<boolean> {
  const path = state.dreamDiaryActionArchivePath;
  if (!path) {
    return false;
  }
  if (await copyToClipboard(path)) {
    state.dreamDiaryActionMessage = {
      kind: "success",
      text: t("dreaming.actions.archivePathCopied"),
    };
    return true;
  }
  state.dreamDiaryActionMessage = {
    kind: "error",
    text: t("dreaming.actions.archivePathCopyFailed"),
  };
  return false;
}

export async function dedupeDreamDiary(state: DreamingState): Promise<boolean> {
  return runDreamDiaryAction(state, "doctor.memory.dedupeDreamDiary");
}

async function writeDreamingPatch(
  state: DreamingState,
  config: DreamingConfigCapability,
  patch: Record<string, unknown>,
): Promise<boolean> {
  if (state.dreamingModeSaving) {
    return false;
  }

  state.dreamingModeSaving = true;
  state.dreamingStatusError = null;
  try {
    const updated = await config.patch({
      raw: patch,
      note: "Dreaming settings updated from the Dreaming tab.",
    });
    if (!updated) {
      state.dreamingStatusError =
        config.state.lastError ?? state.lastError ?? t("dreaming.actions.updateFailed");
    }
    return updated;
  } finally {
    state.dreamingModeSaving = false;
  }
}

function lookupIncludesDreamingProperty(value: unknown): boolean {
  const lookup = asRecord(value);
  const children = Array.isArray(lookup?.children) ? lookup.children : [];
  for (const child of children) {
    const childRecord = asRecord(child);
    if (normalizeTrimmedString(childRecord?.key) === "dreaming") {
      return true;
    }
  }
  return false;
}

function lookupDisallowsUnknownProperties(value: unknown): boolean {
  const lookup = asRecord(value);
  const schema = asRecord(lookup?.schema);
  return schema?.additionalProperties === false;
}

/**
 * Whether the slot-owning memory plugin's config schema can hold `dreaming`.
 * Only a closed schema without the child proves it cannot. An unreachable
 * gateway or a failed lookup answers "unknown", which callers treat as
 * optimistic but must not cache: the gateway still has the final say, and a
 * cached guess would survive the reconnect that could settle it.
 * Shared by the enablement toggle and the Memory page's Dreaming tab.
 */
export async function resolveDreamingConfigPathSupport(
  config: Pick<DreamingConfigCapability, "lookupSchemaPath" | "state">,
  pluginId: string,
): Promise<DreamingConfigPathSupport> {
  if (!config.state.client || !config.state.connected) {
    return "unknown";
  }
  try {
    const lookup = await config.lookupSchemaPath(`plugins.entries.${pluginId}.config`);
    if (lookupIncludesDreamingProperty(lookup)) {
      return "supported";
    }
    return lookupDisallowsUnknownProperties(lookup) ? "unsupported" : "supported";
  } catch {
    return "unknown";
  }
}

async function ensureDreamingPathSupported(
  state: DreamingState,
  config: DreamingConfigCapability,
  pluginId: string,
): Promise<boolean> {
  // "unknown" stays optimistic: the gateway rejects the write if it is wrong.
  if ((await resolveDreamingConfigPathSupport(config, pluginId)) !== "unsupported") {
    return true;
  }
  const message = t("dreaming.actions.unsupportedPlugin", { pluginId });
  state.dreamingStatusError = message;
  state.lastError = message;
  return false;
}

export async function updateDreamingEnabled(
  state: DreamingState,
  config: DreamingConfigCapability,
  enabled: boolean,
): Promise<boolean> {
  if (state.dreamingModeSaving) {
    return false;
  }
  if (!config.state.configSnapshot?.hash) {
    state.dreamingStatusError = t("dreaming.actions.configHashMissing");
    return false;
  }
  let dreamingConfig = resolveConfiguredDreamingFromStatus(state);
  if (!dreamingConfig) {
    await loadDreamingStatus(state);
    dreamingConfig = resolveConfiguredDreamingFromStatus(state);
  }
  if (!dreamingConfig) {
    state.dreamingStatusError = "Dreaming status unavailable; refresh and retry.";
    return false;
  }
  const { pluginId } = dreamingConfig;
  if (pluginId.toLowerCase() === "none") {
    state.dreamingStatusError =
      "Dreaming is disabled by memory.dreaming=none; choose a dreaming memory plugin before enabling.";
    return false;
  }
  if (!(await ensureDreamingPathSupported(state, config, pluginId))) {
    return false;
  }
  const ok = await writeDreamingPatch(state, config, {
    plugins: {
      entries: {
        [pluginId]: {
          config: {
            dreaming: {
              enabled,
            },
          },
        },
      },
    },
  });
  if (ok && state.dreamingStatus) {
    state.dreamingStatus = {
      ...state.dreamingStatus,
      enabled,
    };
  }
  return ok;
}
