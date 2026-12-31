import type http from 'node:http';
import { RakkoError, type RuntimeKind } from '@rakko/contracts';
import type { ModelGatewayService } from '@rakko/service-model-gateway';
import type { OrcaCoordinatorService } from '@rakko/service-orca-coordinator';
import type { SessionRuntimeService } from '@rakko/service-session-runtime';
import type { SoloDatabase } from '../db.js';
import {
  MAX_INTERNAL_BODY_BYTES,
  readRequestBodyUtf8,
  requireSessionToken,
  sendApiError,
  sendJson,
  type ProjectIdResolver,
} from './http-utils.js';

export interface OrcaRouteDeps {
  db: SoloDatabase;
  modelGateway: ModelGatewayService;
  orcaCoordinator: OrcaCoordinatorService;
  sessionRuntime: SessionRuntimeService;
  resolveProjectIdForSession: ProjectIdResolver;
}

/**
 * Stage B1: Host-authenticated Orca Lead & Worker HTTP bridge for Pi (/api/orca/*).
 */
export function handleOrcaRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  deps: OrcaRouteDeps,
): boolean {
  if (req.method !== 'POST' || !url.pathname.startsWith('/api/orca/')) {
    return false;
  }

  const { db, modelGateway, orcaCoordinator, sessionRuntime, resolveProjectIdForSession } = deps;

  void (async () => {
    try {
      const tokenRec = requireSessionToken(req, modelGateway);
      const body = JSON.parse((await readRequestBodyUtf8(req, MAX_INTERNAL_BODY_BYTES)) || '{}') as Record<
        string,
        unknown
      >;
      const ctx = db.createRequestContext(`trc_orca_${Date.now()}`);
      const session = await sessionRuntime.getSession(ctx, { sessionId: tokenRec.sessionId }).catch(() => null);
      const callerBinding = orcaCoordinator.getBindingForSession(tokenRec.sessionId);

      let result: unknown;
      if (url.pathname === '/api/orca/worker/send-to-lead') {
        if (!callerBinding || callerBinding.orcaRole !== 'worker') {
          throw new RakkoError('FORBIDDEN', 'Only Orca Worker sessions can call send_to_lead');
        }
        result = await orcaCoordinator.sendToLead(ctx, {
          binding: callerBinding,
          workerIdParam: typeof body.workerId === 'string' ? body.workerId : undefined,
          message: String(body.message ?? ''),
          statusHint:
            typeof body.statusHint === 'string' ? (body.statusHint as 'in_review' | 'blocked' | 'info') : undefined,
          delivery: typeof body.delivery === 'string' ? (body.delivery as 'queue' | 'steer') : undefined,
          silent: typeof body.silent === 'boolean' ? body.silent : undefined,
          artifacts: Array.isArray(body.artifacts) ? body.artifacts.map(String) : undefined,
        });
      } else if (url.pathname.startsWith('/api/orca/lead/')) {
        if (callerBinding?.orcaRole === 'worker') {
          throw new RakkoError('FORBIDDEN', 'Orca Worker sessions cannot call Lead orchestration tools');
        }
        const toolName = url.pathname.slice('/api/orca/lead/'.length);
        const requireLeadTeamId = () => {
          const teamId = callerBinding?.orcaRole === 'lead' ? callerBinding.teamId : undefined;
          if (!teamId) throw new RakkoError('CONFLICT', 'No active Orca team for this session; call start_team first');
          return teamId;
        };

        switch (toolName) {
          case 'start_team': {
            const projectId = await resolveProjectIdForSession(ctx, session);
            result = await orcaCoordinator.startTeam(ctx, {
              leadSessionId: tokenRec.sessionId,
              title:
                typeof body.title === 'string' && body.title.trim() ? body.title.trim() : (session?.title ?? 'Orca Team'),
              workingDir: session?.workingDir ?? process.cwd(),
              projectId,
              savedTeamId: typeof body.savedTeamId === 'string' ? body.savedTeamId : undefined,
              defaultPermissionMode:
                typeof body.defaultPermissionMode === 'string'
                  ? (body.defaultPermissionMode as 'read-only' | 'workspace-write' | 'full-access')
                  : undefined,
            });
            break;
          }
          case 'create_workers':
            result = await orcaCoordinator.createWorkers(ctx, {
              teamId: requireLeadTeamId(),
              workers: Array.isArray(body.workers)
                ? (body.workers as Parameters<OrcaCoordinatorService['createWorkers']>[1]['workers'])
                : [],
            });
            break;
          case 'list_workers':
            result = await orcaCoordinator.listWorkers(ctx, {
              teamId: requireLeadTeamId(),
              includeArchived: Boolean(body.includeArchived),
            });
            break;
          case 'switch_focus':
            result = await orcaCoordinator.switchFocus(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
            });
            break;
          case 'send_to_worker':
            result = await orcaCoordinator.sendToWorker(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
              message: String(body.message ?? ''),
              delivery: typeof body.delivery === 'string' ? (body.delivery as 'queue' | 'steer') : undefined,
              batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
            });
            break;
          case 'interrupt_worker':
            result = await orcaCoordinator.interruptWorker(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
              message: String(body.message ?? ''),
              batchId: typeof body.batchId === 'string' ? body.batchId : undefined,
            });
            break;
          case 'get_worker_queue_status':
            result = await orcaCoordinator.queueGet(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
            });
            break;
          case 'update_queued_message':
            result = await orcaCoordinator.queueUpdate(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageId: String(body.queuedMessageId ?? ''),
              message: String(body.message ?? ''),
              expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
            });
            break;
          case 'cancel_queued_message':
            result = await orcaCoordinator.queueCancel(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageId: String(body.queuedMessageId ?? ''),
              expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
            });
            break;
          case 'merge_queued_messages':
            result = await orcaCoordinator.queueMerge(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageIds: Array.isArray(body.queuedMessageIds) ? body.queuedMessageIds.map(String) : [],
              message: String(body.message ?? ''),
              expectedVersion: Number(body.expectedVersion ?? 0),
            });
            break;
          case 'move_queued_message':
            result = await orcaCoordinator.queueMove(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageId: String(body.queuedMessageId ?? ''),
              position: Number(body.position ?? 0),
              expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
            });
            break;
          case 'hold_queued_message':
            result = await orcaCoordinator.queueHold(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageId: String(body.queuedMessageId ?? ''),
              expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
            });
            break;
          case 'release_queue_hold':
            result = await orcaCoordinator.queueRelease(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageId: String(body.queuedMessageId ?? ''),
              expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : undefined,
            });
            break;
          case 'steer_queued_message':
            result = await orcaCoordinator.queueSteer(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: typeof body.workerRef === 'string' ? body.workerRef : undefined,
              queuedMessageId: String(body.queuedMessageId ?? ''),
            });
            break;
          case 'update_worker':
            result = await orcaCoordinator.updateWorker(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
              role: typeof body.role === 'string' ? body.role : undefined,
              label: typeof body.label === 'string' ? body.label : undefined,
            });
            break;
          case 'set_worker_runtime':
            result = await orcaCoordinator.setWorkerRuntime(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
              harness: typeof body.harness === 'string' ? (body.harness as RuntimeKind) : undefined,
              modelGroup: typeof body.modelGroup === 'string' ? body.modelGroup : undefined,
              permissionMode:
                typeof body.permissionMode === 'string'
                  ? (body.permissionMode as 'read-only' | 'workspace-write' | 'full-access')
                  : undefined,
              executionNodeId: typeof body.executionNodeId === 'string' ? body.executionNodeId : undefined,
            });
            break;
          case 'idle_worker':
            result = await orcaCoordinator.idleWorker(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
              reason: typeof body.reason === 'string' ? body.reason : undefined,
            });
            break;
          case 'archive_worker':
            result = await orcaCoordinator.archiveWorker(ctx, {
              teamId: requireLeadTeamId(),
              workerRef: String(body.workerRef ?? ''),
              diffDisposition:
                typeof body.diffDisposition === 'string'
                  ? (body.diffDisposition as 'merge' | 'keep_branch' | 'discard')
                  : undefined,
            });
            break;
          case 'end_team':
            result = await orcaCoordinator.endTeam(ctx, {
              teamId: requireLeadTeamId(),
              archiveWorkers: typeof body.archiveWorkers === 'boolean' ? body.archiveWorkers : undefined,
              diffDisposition:
                typeof body.diffDisposition === 'string'
                  ? (body.diffDisposition as 'merge' | 'keep_branch' | 'discard')
                  : undefined,
            });
            break;
          case 'wait_for_batch':
            result = await orcaCoordinator.waitForBatch(ctx, {
              teamId: requireLeadTeamId(),
              batchId: String(body.batchId ?? ''),
              timeoutSec: typeof body.timeoutSec === 'number' ? body.timeoutSec : undefined,
            });
            break;
          case 'read_report':
            result = await orcaCoordinator.readReport(ctx, {
              teamId: requireLeadTeamId(),
              reportId: String(body.reportId ?? ''),
              offset: typeof body.offset === 'number' ? body.offset : undefined,
              limit: typeof body.limit === 'number' ? body.limit : undefined,
            });
            break;
          case 'list_saved_teams':
            result = await orcaCoordinator.listSavedTeams(ctx);
            break;
          case 'save_team':
            result = await orcaCoordinator.saveTeam(ctx, {
              savedTeamId: typeof body.savedTeamId === 'string' ? body.savedTeamId : undefined,
              name: String(body.name ?? ''),
              defaultPermissionMode:
                typeof body.defaultPermissionMode === 'string'
                  ? (body.defaultPermissionMode as 'read-only' | 'workspace-write' | 'full-access')
                  : undefined,
              members: Array.isArray(body.members)
                ? (body.members as Parameters<OrcaCoordinatorService['saveTeam']>[1]['members'])
                : [],
              expectedRevision: typeof body.expectedRevision === 'number' ? body.expectedRevision : undefined,
            });
            break;
          case 'delete_saved_team':
            result = await orcaCoordinator.deleteSavedTeam(ctx, { savedTeamId: String(body.savedTeamId ?? '') });
            break;
          default:
            throw new RakkoError('NOT_FOUND', `Unknown Orca tool: ${toolName}`);
        }
      } else {
        throw new RakkoError('NOT_FOUND', `Unknown Orca endpoint: ${url.pathname}`);
      }

      sendJson(res, 200, { ok: true, result });
    } catch (err) {
      sendApiError(res, err);
    }
  })();
  return true;
}
