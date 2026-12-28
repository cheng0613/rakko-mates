import { z } from 'zod';
import { RakkoErrorPayloadSchema } from './errors.js';

export const StreamChannelSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('session'), sessionId: z.string().min(1), afterSeq: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('orca_team'), teamId: z.string().min(1) }),
  z.object({ kind: z.literal('workflow_run'), runId: z.string().min(1) }),
  z.object({ kind: z.literal('cua_session'), cuaSessionId: z.string().min(1) }),
  z.object({ kind: z.literal('workspace_inbox') }),
]);
export type StreamChannel = z.infer<typeof StreamChannelSchema>;

export const ClientWsFrameSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('rpc.req'),
    id: z.string().min(1),
    method: z.string().min(1),
    params: z.unknown().optional(),
    idempotencyKey: z.string().min(1).optional(),
  }),
  z.object({
    type: z.literal('stream.subscribe'),
    subscriptionId: z.string().min(1),
    channel: StreamChannelSchema,
  }),
  z.object({
    type: z.literal('stream.unsubscribe'),
    subscriptionId: z.string().min(1),
  }),
  z.object({
    type: z.literal('pty.open'),
    ptyId: z.string().min(1),
    nodeId: z.string().min(1),
    cwd: z.string().min(1),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('pty.data'),
    ptyId: z.string().min(1),
    dataBase64: z.string(),
  }),
  z.object({
    type: z.literal('pty.resize'),
    ptyId: z.string().min(1),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  z.object({
    type: z.literal('pty.close'),
    ptyId: z.string().min(1),
  }),
  z.object({
    type: z.literal('cua.novnc.attach'),
    cuaSessionId: z.string().min(1),
    leaseToken: z.string().min(1),
  }),
  z.object({
    type: z.literal('cua.novnc.data'),
    cuaSessionId: z.string().min(1),
    payloadBase64: z.string(),
  }),
  z.object({
    type: z.literal('cua.novnc.detach'),
    cuaSessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().int().nonnegative(),
  }),
]);
export type ClientWsFrame = z.infer<typeof ClientWsFrameSchema>;

export const ServerWsFrameSchema = z.union([
  z.object({
    type: z.literal('rpc.res'),
    id: z.string().min(1),
    ok: z.literal(true),
    result: z.unknown(),
  }),
  z.object({
    type: z.literal('rpc.res'),
    id: z.string().min(1),
    ok: z.literal(false),
    error: RakkoErrorPayloadSchema,
  }),
  z.object({
    type: z.literal('stream.event'),
    subscriptionId: z.string().min(1),
    topic: z.string().min(1),
    seq: z.number().int().nonnegative().optional(),
    data: z.unknown(),
  }),
  z.object({
    type: z.literal('pty.data'),
    ptyId: z.string().min(1),
    dataBase64: z.string(),
  }),
  z.object({
    type: z.literal('pty.exit'),
    ptyId: z.string().min(1),
    exitCode: z.number().int(),
  }),
  z.object({
    type: z.literal('cua.novnc.data'),
    cuaSessionId: z.string().min(1),
    payloadBase64: z.string(),
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().int().nonnegative(),
  }),
]);
export type ServerWsFrame = z.infer<typeof ServerWsFrameSchema>;

/** Attention Inbox priority levels aligned with DESIGN.md & spec 06. */
export const AttentionPrioritySchema = z.enum(['P0', 'P1', 'P2', 'P3', 'P4']);
export type AttentionPriority = z.infer<typeof AttentionPrioritySchema>;

export const AttentionInboxItemSchema = z.object({
  id: z.string().min(1),
  priority: AttentionPrioritySchema,
  kind: z.enum([
    'cua_takeover',
    'tool_approval',
    'workflow_human_gate',
    'app_permission_reapproval',
    'budget_or_depth_trip',
    'worker_error',
    'async_question',
    'delivery_review',
  ]),
  title: z.string().min(1),
  summary: z.string().optional(),
  sourceModule: z.string().min(1),
  targetRoute: z.string().min(1),
  createdAtMs: z.number().int().nonnegative(),
});
export type AttentionInboxItem = z.infer<typeof AttentionInboxItemSchema>;
