import crypto from 'node:crypto';
import { RakkoError, type KnowledgeVaultRecord, type RequestContext } from '@rakko/contracts';
import { defaultMcpTransportDriver } from '../mcp-gateway.js';
import { createAssetsKbContextDomain } from './assets-kb-context.js';
import { createMemorySkillsMcpDomain } from './memory-skills-mcp.js';
import { createSchedulerDomain } from './scheduler.js';
import type {
  KmDomainDeps,
  KnowledgeMemoryService,
  KnowledgeMemoryServiceOptions,
  SecretCipherAdapter,
} from './types.js';
import { createVaultsDomain } from './vaults.js';
import { createWikiCoreDomain } from './wiki-core.js';
import { createWikiGraphRevisionsDomain } from './wiki-graph-revisions.js';

export type { KnowledgeMemoryService, KnowledgeMemoryServiceOptions, SecretCipherAdapter } from './types.js';
export { registerKnowledgeMemoryEndpoints } from './endpoints.js';

function createEphemeralFallbackCipher(): SecretCipherAdapter {
  const key = crypto.randomBytes(32);
  return {
    encrypt(plaintext: string): string {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
    },
    decrypt(ciphertext: string): string {
      const [, ivB64, tagB64, encB64] = ciphertext.split(':');
      if (!ivB64 || !tagB64 || !encB64) throw new RakkoError('INTERNAL_ERROR', 'Corrupted MCP secret envelope');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(encB64, 'base64')), decipher.final()]).toString('utf8');
    },
  };
}

export function createKnowledgeMemoryService(opts: KnowledgeMemoryServiceOptions): KnowledgeMemoryService {
  const { repository, memoryRootDir, assetsRootDir, userSkillsDir } = opts;
  const secretCipher = opts.secretCipher ?? createEphemeralFallbackCipher();
  const mcpTransport = opts.mcpTransport ?? defaultMcpTransportDriver;
  const getNowMs = opts.nowMs ?? (() => Date.now());

  const defaultPersonalVaultId = (actorUserId: string): string =>
    `kvl_personal_${actorUserId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;

  const isPersonalVaultId = (targetId: string): boolean => targetId.startsWith('kvl_personal_');

  const canReadVault = (
    ctx: RequestContext,
    vault: KnowledgeVaultRecord | undefined,
    targetId?: string,
  ): boolean => {
    const id = targetId ?? vault?.id ?? '';
    const isPersonal = vault?.scope === 'personal' || isPersonalVaultId(id);
    if (!isPersonal) return true;
    if (ctx.orcaRole === 'worker') return false;
    if (ctx.channelOrigin && !ctx.channelOrigin.verified) return false;
    if (vault?.ownerUserId) {
      if (vault.ownerUserId !== ctx.actorUserId) return false;
    } else if (isPersonalVaultId(id) && id !== defaultPersonalVaultId(ctx.actorUserId)) {
      return false;
    }
    return true;
  };

  const assertVaultAccess = (ctx: RequestContext, targetId: string, mode: 'read' | 'write'): void => {
    const trimmed = targetId.trim();
    if (!trimmed) return;
    const vault = repository.getKnowledgeVault(ctx.workspaceId, trimmed);
    const isPersonal = vault?.scope === 'personal' || isPersonalVaultId(trimmed);
    if (isPersonal) {
      if (ctx.orcaRole === 'worker') {
        throw new RakkoError(
          'FORBIDDEN',
          'Orca Worker sessions are isolated from personal knowledge vaults.',
          { traceId: ctx.traceId },
        );
      }
      if (ctx.channelOrigin && !ctx.channelOrigin.verified) {
        throw new RakkoError(
          'FORBIDDEN',
          'Unverified external sessions cannot access personal knowledge vaults.',
          { traceId: ctx.traceId },
        );
      }
      if (vault?.ownerUserId) {
        if (vault.ownerUserId !== ctx.actorUserId) {
          throw new RakkoError('FORBIDDEN', 'Personal knowledge vault belongs to another user.', {
            traceId: ctx.traceId,
          });
        }
      } else if (isPersonalVaultId(trimmed) && trimmed !== defaultPersonalVaultId(ctx.actorUserId)) {
        // Fail closed before the target user's personal vault row has even been materialized
        throw new RakkoError('FORBIDDEN', 'Personal knowledge vault belongs to another user.', {
          traceId: ctx.traceId,
        });
      }
    }
    if (vault && mode === 'write' && vault.readonly) {
      throw new RakkoError('FORBIDDEN', `Knowledge vault "${vault.title}" is read-only.`, {
        traceId: ctx.traceId,
      });
    }
  };

  let assembledService: KnowledgeMemoryService | undefined;
  const getService = (): KnowledgeMemoryService => {
    if (!assembledService) {
      throw new RakkoError('INTERNAL_ERROR', 'KnowledgeMemoryService has not finished initializing');
    }
    return assembledService;
  };

  const deps: KmDomainDeps = {
    repository,
    eventBus: opts.eventBus,
    memoryRootDir,
    assetsRootDir,
    userSkillsDir,
    secretCipher,
    mcpTransport,
    getNowMs,
    onScheduleFire: opts.onScheduleFire,
    fastSummarize: opts.fastSummarize,
    defaultPersonalVaultId,
    isPersonalVaultId,
    canReadVault,
    assertVaultAccess,
    getService,
  };

  const service: KnowledgeMemoryService = {
    repository,
    ...createMemorySkillsMcpDomain(deps),
    ...createAssetsKbContextDomain(deps),
    ...createWikiCoreDomain(deps),
    ...createWikiGraphRevisionsDomain(deps),
    ...createVaultsDomain(deps),
    ...createSchedulerDomain(deps),
  };
  assembledService = service;
  return service;
}
