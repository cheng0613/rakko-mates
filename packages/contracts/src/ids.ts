import { z } from 'zod';

export const ID_PREFIXES = {
  organization: 'org_',
  workspace: 'ws_',
  user: 'usr_',
  node: 'nod_',
  project: 'prj_',
  worktree: 'wt_',
  teammate: 'tmt_',
  teamBlueprint: 'bp_',
  knowledgeBase: 'kb_',
  approval: 'apr_',
  session: 'ses_',
  sessionEvent: 'ev_',
  sessionHandover: 'hnd_',
  sessionQueueItem: 'squ_',
  sessionCheckpoint: 'chk_',
  orcaTeam: 'tm_',
  orcaWorker: 'wrk_',
  orcaDispatch: 'dsp_',
  taskNode: 'tsk_',
  orcaQueueItem: 'que_',
  kbDocument: 'doc_',
  asyncQuestion: 'qst_',
  workflow: 'wf_',
  workflowRun: 'wfr_',
  workflowStepRun: 'wfs_',
  cuaSession: 'cus_',
  cuaTakeover: 'ctk_',
  hostedApp: 'app_',
  hostedAppRelease: 'rel_',
  hostedAppInstall: 'ins_',
  hostedAppShareLink: 'shr_',
  schedule: 'sch_',
  saga: 'sag_',
  memoryEntry: 'mem_',
  skill: 'skl_',
  mcpServer: 'mcp_',
  projectAsset: 'ast_',
  contextEntry: 'ctx_',
  orcaReport: 'rpt_',
  orcaSavedTeam: 'stm_',
  wikiPage: 'wik_',
  wikiLog: 'wlg_',
  wikiRevision: 'wrv_',
  contextSnapshot: 'csn_',
  knowledgeVault: 'kvl_',
} as const;

export type IdEntity = keyof typeof ID_PREFIXES;
export type IdPrefix = (typeof ID_PREFIXES)[IdEntity];
export type PrefixedId<P extends IdPrefix = IdPrefix> = `${P}${string}`;

const CROCKFORD_BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_BODY_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

let lastTimeMs = -1;
const lastRandom = new Uint8Array(16);

function encodeTime(timeMs: number): string {
  let value = timeMs;
  let out = '';
  for (let i = 0; i < 10; i++) {
    out = CROCKFORD_BASE32[value % 32]! + out;
    value = Math.floor(value / 32);
  }
  return out;
}

function nextRandomChars(timeMs: number): string {
  if (timeMs === lastTimeMs) {
    for (let i = 15; i >= 0; i--) {
      if (lastRandom[i]! < 31) {
        lastRandom[i] = lastRandom[i]! + 1;
        break;
      }
      lastRandom[i] = 0;
    }
  } else {
    lastTimeMs = timeMs;
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    for (let i = 0; i < 16; i++) {
      lastRandom[i] = bytes[i]! & 31;
    }
  }
  let out = '';
  for (let i = 0; i < 16; i++) {
    out += CROCKFORD_BASE32[lastRandom[i]!]!;
  }
  return out;
}

/** Browser- and Node-safe monotonic Crockford Base32 ULID with entity prefix. */
export function createPrefixedId<P extends IdPrefix>(prefix: P, nowMs: number = Date.now()): PrefixedId<P> {
  if (!Number.isInteger(nowMs) || nowMs < 0 || nowMs > 0xffff_ffff_ffff) {
    throw new RangeError(`Invalid ULID timestamp: ${nowMs}`);
  }
  return `${prefix}${encodeTime(nowMs)}${nextRandomChars(nowMs)}` as PrefixedId<P>;
}

export function isPrefixedId<P extends IdPrefix>(value: unknown, prefix: P): value is PrefixedId<P> {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return false;
  return ULID_BODY_RE.test(value.slice(prefix.length));
}

export function prefixedIdSchema<P extends IdPrefix>(prefix: P) {
  return z
    .string()
    .refine((v): v is PrefixedId<P> => isPrefixedId(v, prefix), {
      message: `Expected ULID with prefix "${prefix}"`,
    });
}
