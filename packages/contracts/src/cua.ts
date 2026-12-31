import { z } from 'zod';

/** CUA target kinds. Stage B ships `browser_cdp`; desktop/docker/novnc kinds are Stage D. */
export const CuaDesktopTargetKindSchema = z.enum([
  'browser_cdp',
  'host_desktop',
  'sandbox_docker',
  'cua_sandbox_sdk',
]);
export type CuaDesktopTargetKind = z.infer<typeof CuaDesktopTargetKindSchema>;

export const CUA_TOOL_NAMES = [
  'cua_observe',
  'cua_click',
  'cua_type',
  'cua_hotkey',
  'cua_scroll',
  'cua_drag',
  'cua_open_url',
  'cua_wait',
  'cua_assert',
  'cua_request_human_takeover',
  'cua_close',
] as const;
export const CuaToolNameSchema = z.enum(CUA_TOOL_NAMES);
export type CuaToolName = z.infer<typeof CuaToolNameSchema>;

export const CuaLogicalSizeSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type CuaLogicalSize = z.infer<typeof CuaLogicalSizeSchema>;

export const CuaViewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  deviceScaleFactor: z.number().positive(),
});
export type CuaViewport = z.infer<typeof CuaViewportSchema>;

export const CuaPointSchema = z.object({ x: z.number(), y: z.number() });
export type CuaPoint = z.infer<typeof CuaPointSchema>;

export const CuaBoundsSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
});
export type CuaBounds = z.infer<typeof CuaBoundsSchema>;

/** Normalized logical canvas size used for all model-facing coordinates (CUA-01). */
export const CUA_LOGICAL_CANVAS: CuaLogicalSize = { width: 1280, height: 800 };
/** Maximum number of interactive elements returned by a single observe. */
export const CUA_MAX_OBSERVE_ELEMENTS = 120;
/** A snapshot id becomes stale after this wall-clock TTL even if untouched. */
export const CUA_SNAPSHOT_TTL_MS = 60_000;

export const CuaSnapshotIdSchema = z
  .string()
  .regex(/^(?:snp_)?[0-9a-z]{4,32}$/, 'Expected a short lowercase snapshot id');
export type CuaSnapshotId = z.infer<typeof CuaSnapshotIdSchema>;

export const CuaElementRefKeySchema = z
  .string()
  .regex(/^#e\d+$/, 'Expected elementRef like #e1');
export type CuaElementRefKey = z.infer<typeof CuaElementRefKeySchema>;

export const CuaElementRefSchema = z.object({
  ref: CuaElementRefKeySchema,
  tag: z.string().min(1),
  role: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  /** Element bounds in logical canvas coordinates. */
  bounds: CuaBoundsSchema,
});
export type CuaElementRef = z.infer<typeof CuaElementRefSchema>;

export const CuaScreenshotSchema = z.object({
  mimeType: z.enum(['image/png', 'image/jpeg']),
  dataBase64: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type CuaScreenshot = z.infer<typeof CuaScreenshotSchema>;

export const CuaScreenHashSchema = z
  .string()
  .regex(/^[0-9a-f]{16}$/, 'Expected 16-hex-char 64-bit dHash');
/** Alias matching the plan vocabulary. */
export const CuaDhashSchema = CuaScreenHashSchema;

export const CuaObserveResultSchema = z.object({
  cuaSessionId: z.string().min(1),
  snapshotId: CuaSnapshotIdSchema,
  url: z.string(),
  title: z.string(),
  logicalSize: CuaLogicalSizeSchema,
  viewport: CuaViewportSchema,
  elements: z.array(CuaElementRefSchema),
  truncated: z.boolean(),
  domText: z.string().optional(),
  screenshot: CuaScreenshotSchema.optional(),
  screenHash: CuaScreenHashSchema,
  issuedAtMs: z.number().int().nonnegative(),
});
export type CuaObserveResult = z.infer<typeof CuaObserveResultSchema>;

export const CuaActionKindSchema = z.enum([
  'click',
  'type',
  'hotkey',
  'scroll',
  'drag',
  'open_url',
  'wait',
]);
export type CuaActionKind = z.infer<typeof CuaActionKindSchema>;

const CuaActionBase = {
  cuaSessionId: z.string().min(1),
  snapshotId: CuaSnapshotIdSchema.optional(),
};

export const CuaActionInputSchema = z.union([
  z
    .object({
      action: z.literal('click'),
      ...CuaActionBase,
      elementRef: CuaElementRefKeySchema.optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      button: z.enum(['left', 'right', 'middle']).optional(),
      count: z.number().int().min(1).max(3).optional(),
    })
    .superRefine((value, ctx) => {
      const hasRef = typeof value.elementRef === 'string' && value.elementRef.length > 0;
      const hasPoint = typeof value.x === 'number' && typeof value.y === 'number';
      if (!hasRef && !hasPoint) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'click requires elementRef or both x and y logical coordinates',
        });
      }
    }),
  z
    .object({
      action: z.literal('type'),
      ...CuaActionBase,
      elementRef: CuaElementRefKeySchema.optional(),
      text: z.string().optional(),
      secretRef: z.string().min(1).optional(),
      clearFirst: z.boolean().optional(),
      pressEnter: z.boolean().optional(),
    })
    .superRefine((value, ctx) => {
      if (typeof value.text !== 'string' && !value.secretRef) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'type requires text or secretRef',
        });
      }
    }),
  z.object({
    action: z.literal('hotkey'),
    ...CuaActionBase,
    keys: z.array(z.string().min(1)).min(1).max(4),
  }),
  z.object({
    action: z.literal('scroll'),
    ...CuaActionBase,
    x: z.number().optional(),
    y: z.number().optional(),
    deltaX: z.number(),
    deltaY: z.number(),
  }),
  z.object({
    action: z.literal('drag'),
    ...CuaActionBase,
    from: CuaPointSchema,
    to: CuaPointSchema,
  }),
  z.object({
    action: z.literal('open_url'),
    cuaSessionId: z.string().min(1),
    url: z.string().min(1),
    waitUntil: z.enum(['load', 'networkidle']).optional(),
  }),
  z.object({
    action: z.literal('wait'),
    cuaSessionId: z.string().min(1),
    ms: z.number().int().min(0).max(10_000),
  }),
]);
export type CuaActionInput = z.infer<typeof CuaActionInputSchema>;

export const CuaStuckStateSchema = z.object({
  consecutiveNoChange: z.number().int().nonnegative(),
  level: z.enum(['ok', 'warn', 'abort']),
  hammingDistance: z.number().int().min(0).max(64).optional(),
});
export type CuaStuckState = z.infer<typeof CuaStuckStateSchema>;

export const CuaActionResultSchema = z.object({
  cuaSessionId: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  action: CuaActionKindSchema,
  /** Current valid snapshot id, or empty string when the action invalidated it. */
  snapshotId: z.string(),
  snapshotInvalidated: z.boolean(),
  mustObserve: z.boolean(),
  screenHash: CuaScreenHashSchema,
  stuck: CuaStuckStateSchema,
  warning: z.string().optional(),
  takeoverId: z.string().optional(),
});
export type CuaActionResult = z.infer<typeof CuaActionResultSchema>;

export const CuaCheckSchema = z.union([
  z.object({
    kind: z.literal('element_exists'),
    selector: z.string().min(1),
  }),
  z.object({
    kind: z.literal('element_visible'),
    selector: z.string().min(1),
  }),
  z.object({
    kind: z.literal('text_contains'),
    selector: z.string().min(1).optional(),
    text: z.string().min(1).optional(),
    expected: z.string().min(1).optional(),
    value: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('url_matches'),
    pattern: z.string().min(1).optional(),
    expected: z.string().min(1).optional(),
    value: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('title_contains'),
    text: z.string().min(1).optional(),
    expected: z.string().min(1).optional(),
    value: z.string().min(1).optional(),
  }),
  z.object({
    kind: z.literal('element_value'),
    selector: z.string().min(1),
    value: z.string().optional(),
    expected: z.string().optional(),
  }),
]);
export type CuaCheck = z.infer<typeof CuaCheckSchema>;

export const CuaCheckResultSchema = z.object({
  check: CuaCheckSchema,
  passed: z.boolean(),
  message: z.string().optional(),
  actual: z.string().optional(),
});
export type CuaCheckResult = z.infer<typeof CuaCheckResultSchema>;

export const CuaAcceptanceReportSchema = z.object({
  cuaSessionId: z.string().min(1),
  passed: z.boolean(),
  checks: z.array(CuaCheckResultSchema),
  failedChecks: z.array(z.string()),
  screenshots: z.array(CuaScreenshotSchema),
});
export type CuaAcceptanceReport = z.infer<typeof CuaAcceptanceReportSchema>;

export const CuaActionStepSchema = z
  .object({
    action: CuaActionKindSchema,
    elementRef: CuaElementRefKeySchema.optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    count: z.number().int().min(1).max(3).optional(),
    text: z.string().optional(),
    secretRef: z.string().min(1).optional(),
    clearFirst: z.boolean().optional(),
    pressEnter: z.boolean().optional(),
    keys: z.array(z.string().min(1)).min(1).max(4).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional(),
    from: CuaPointSchema.optional(),
    to: CuaPointSchema.optional(),
    url: z.string().min(1).optional(),
    waitUntil: z.enum(['load', 'networkidle']).optional(),
    ms: z.number().int().min(0).max(10_000).optional(),
  })
  .passthrough();
export type CuaActionStep = z.infer<typeof CuaActionStepSchema>;

export const CuaActionNodeConfigSchema = z
  .object({
    prompt: z.string().optional(),
    url: z.string().optional(),
    steps: z.array(CuaActionStepSchema).optional(),
    checks: z.array(CuaCheckSchema).optional(),
    captureScreenshot: z.boolean().optional(),
    onError: z.string().optional(),
  })
  .passthrough();
export type CuaActionNodeConfig = z.infer<typeof CuaActionNodeConfigSchema>;

export const CuaTakeoverCategorySchema = z.enum([
  'captcha',
  'login',
  'sensitive_action',
  'stalled',
]);
export type CuaTakeoverCategory = z.infer<typeof CuaTakeoverCategorySchema>;

export const CuaTakeoverRecordSchema = z.object({
  id: z.string().min(1),
  cuaSessionId: z.string().min(1),
  category: CuaTakeoverCategorySchema,
  reason: z.string().min(1),
  status: z.enum(['pending', 'resumed']),
  createdAtMs: z.number().int().nonnegative(),
  resumedAtMs: z.number().int().nonnegative().optional(),
});
export type CuaTakeoverRecord = z.infer<typeof CuaTakeoverRecordSchema>;

export const CuaSessionStatusSchema = z.enum([
  'idle',
  'active',
  'awaiting_human',
  'released',
]);
export type CuaSessionStatus = z.infer<typeof CuaSessionStatusSchema>;

export const CuaSessionRecordSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  targetKind: CuaDesktopTargetKindSchema,
  status: CuaSessionStatusSchema,
  url: z.string(),
  title: z.string().optional(),
  logicalSize: CuaLogicalSizeSchema,
  viewport: CuaViewportSchema,
  snapshotId: CuaSnapshotIdSchema.optional(),
  screenHash: CuaScreenHashSchema.optional(),
  takeoverEpoch: z.number().int().nonnegative(),
  activeTakeoverId: z.string().optional(),
  stepCount: z.number().int().nonnegative(),
  ownerSessionId: z.string().optional(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
  releasedAtMs: z.number().int().nonnegative().optional(),
});
export type CuaSessionRecord = z.infer<typeof CuaSessionRecordSchema>;

export const CuaTimelineStepRecordSchema = z.object({
  id: z.string().min(1),
  cuaSessionId: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  action: CuaActionKindSchema,
  toolName: CuaToolNameSchema.optional(),
  target: z
    .object({
      elementRef: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
    })
    .optional(),
  argsRedacted: z.record(z.unknown()),
  outcome: z.enum(['ok', 'rejected', 'error']),
  errorCode: z.string().optional(),
  screenHashBefore: CuaScreenHashSchema.optional(),
  screenHashAfter: CuaScreenHashSchema.optional(),
  hammingDistance: z.number().int().min(0).max(64).optional(),
  stuckCount: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative(),
  snapshotBeforeId: z.string().optional(),
  snapshotAfterId: z.string().optional(),
  createdAtMs: z.number().int().nonnegative(),
});
export type CuaTimelineStepRecord = z.infer<typeof CuaTimelineStepRecordSchema>;

export const CuaUrlPolicySchema = z.object({
  allowHosts: z.array(z.string().min(1)).optional(),
  denyHosts: z.array(z.string().min(1)).optional(),
  /** Exact origins (scheme://host[:port]) explicitly allowed even if they resolve to loopback. */
  allowedOrigins: z.array(z.string().min(1)).optional(),
  /** Backwards-compatible alias for allowedOrigins. */
  allowLoopbackOrigins: z.array(z.string().min(1)).optional(),
  /** Defaults to true: reject private/link-local/loopback destinations unless allowlisted. */
  denyPrivateNetwork: z.boolean().optional(),
});
export type CuaUrlPolicy = z.infer<typeof CuaUrlPolicySchema>;

export const CuaNoVncAttachResultSchema = z.object({
  supported: z.boolean(),
  reason: z.string().optional(),
});
export type CuaNoVncAttachResult = z.infer<typeof CuaNoVncAttachResultSchema>;

export const CuaGcResultSchema = z.object({
  scanned: z.number().int().nonnegative(),
  reclaimed: z.number().int().nonnegative(),
});
export type CuaGcResult = z.infer<typeof CuaGcResultSchema>;
