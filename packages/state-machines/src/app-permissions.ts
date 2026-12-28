import type { AiModelTier, AppCapabilities, AppStorageScope, ExternalShareWriteMode } from '@rakko/contracts';

export type CapabilityDimension =
  | 'kvStorage'
  | 'records'
  | 'files'
  | 'knowledgeBase'
  | 'aiCompletion'
  | 'workflows'
  | 'mcpTools'
  | 'networkDomains';

export interface PermissionEscalation {
  dimension: CapabilityDimension;
  reason: string;
  added?: string[];
}

export interface CapabilityDiffResult {
  requiresReapproval: boolean;
  escalations: PermissionEscalation[];
}

const SCOPE_RANK: Record<AppStorageScope, number> = {
  'per-user': 1,
  'per-workspace': 2,
};

const WRITE_MODE_RANK: Record<ExternalShareWriteMode, number> = {
  none: 0,
  'append-only': 1,
  'read-write': 2,
};

const AI_TIER_RANK: Record<AiModelTier, number> = {
  fast: 1,
  standard: 2,
  expert: 3,
  reasoning: 4,
};

function addedItems(prev: readonly string[] | undefined, next: readonly string[] | undefined): string[] {
  const prevSet = new Set(prev ?? []);
  return [...new Set(next ?? [])].filter((item) => !prevSet.has(item));
}

/** Pure 8-dimension app capability diff (APP-03). Any expansion forces human re-approval. */
export function diffAppCapabilities(
  approved: AppCapabilities | undefined,
  next: AppCapabilities | undefined,
): CapabilityDiffResult {
  const escalations: PermissionEscalation[] = [];
  const prev = approved ?? ({} as AppCapabilities);
  const curr = next ?? ({} as AppCapabilities);

  // 1. kvStorage
  if (curr.kvStorage) {
    if (!prev.kvStorage) {
      escalations.push({ dimension: 'kvStorage', reason: 'Enables KV storage' });
    } else if (
      SCOPE_RANK[curr.kvStorage.scope] > SCOPE_RANK[prev.kvStorage.scope] ||
      curr.kvStorage.maxMb > prev.kvStorage.maxMb
    ) {
      escalations.push({ dimension: 'kvStorage', reason: 'Expands KV scope or quota' });
    }
  }

  // 2. records
  if (curr.records) {
    if (!prev.records) {
      escalations.push({
        dimension: 'records',
        reason: 'Enables structured records storage',
        added: curr.records.collections,
      });
    } else {
      const addedCols = addedItems(prev.records.collections, curr.records.collections);
      if (
        addedCols.length > 0 ||
        SCOPE_RANK[curr.records.scope] > SCOPE_RANK[prev.records.scope] ||
        WRITE_MODE_RANK[curr.records.externalShareWriteMode] >
          WRITE_MODE_RANK[prev.records.externalShareWriteMode] ||
        curr.records.maxMb > prev.records.maxMb
      ) {
        escalations.push({
          dimension: 'records',
          reason: 'Expands records collections, scope, external write mode, or quota',
          ...(addedCols.length > 0 ? { added: addedCols } : {}),
        });
      }
    }
  }

  // 3. files
  if (curr.files) {
    if (!prev.files) {
      escalations.push({ dimension: 'files', reason: 'Enables file object storage' });
    } else if (
      SCOPE_RANK[curr.files.scope] > SCOPE_RANK[prev.files.scope] ||
      curr.files.maxFileMb > prev.files.maxFileMb ||
      curr.files.maxTotalMb > prev.files.maxTotalMb
    ) {
      escalations.push({ dimension: 'files', reason: 'Expands file scope or size quota' });
    }
  }

  // 4. knowledgeBase
  if (curr.knowledgeBase && curr.knowledgeBase.mode !== 'none') {
    const prevKb = prev.knowledgeBase;
    if (!prevKb || prevKb.mode === 'none') {
      escalations.push({ dimension: 'knowledgeBase', reason: 'Enables knowledge base access' });
    } else {
      const addedMounts = addedItems(prevKb.mountedReadonlyKbSlugs, curr.knowledgeBase.mountedReadonlyKbSlugs);
      const upgradesDedicated = prevKb.mode !== 'dedicated' && curr.knowledgeBase.mode === 'dedicated';
      if (
        upgradesDedicated ||
        curr.knowledgeBase.maxMb > prevKb.maxMb ||
        (curr.knowledgeBase.allowRuntimeUpload && !prevKb.allowRuntimeUpload) ||
        addedMounts.length > 0
      ) {
        escalations.push({
          dimension: 'knowledgeBase',
          reason: 'Expands knowledge base mode, quota, upload permission, or mounted KBs',
          ...(addedMounts.length > 0 ? { added: addedMounts } : {}),
        });
      }
    }
  }

  // 5. aiCompletion
  if (curr.aiCompletion && curr.aiCompletion.allowedTiers.length > 0) {
    const prevTiers = prev.aiCompletion?.allowedTiers ?? [];
    const maxPrev = prevTiers.reduce((m, t) => Math.max(m, AI_TIER_RANK[t]), 0);
    const addedTiers = addedItems(prevTiers, curr.aiCompletion.allowedTiers);
    const exceedsTier = curr.aiCompletion.allowedTiers.some((t) => AI_TIER_RANK[t] > maxPrev);
    if (addedTiers.length > 0 || exceedsTier) {
      escalations.push({
        dimension: 'aiCompletion',
        reason: 'Adds AI completion model tier(s)',
        added: addedTiers,
      });
    }
  }

  // 6. workflows
  const addedWorkflows = addedItems(prev.workflows, curr.workflows);
  if (addedWorkflows.length > 0) {
    escalations.push({ dimension: 'workflows', reason: 'Adds workflow invocation access', added: addedWorkflows });
  }

  // 7. mcpTools
  const addedMcp = addedItems(prev.mcpTools, curr.mcpTools);
  if (addedMcp.length > 0) {
    escalations.push({ dimension: 'mcpTools', reason: 'Adds MCP tool access', added: addedMcp });
  }

  // 8. networkDomains
  const addedDomains = addedItems(prev.networkDomains, curr.networkDomains);
  if (addedDomains.length > 0) {
    escalations.push({
      dimension: 'networkDomains',
      reason: 'Adds outbound network domain(s)',
      added: addedDomains,
    });
  }

  return {
    requiresReapproval: escalations.length > 0,
    escalations,
  };
}
