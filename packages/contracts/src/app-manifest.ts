import { z } from 'zod';

export const AppSurfaceSchema = z.enum(['sidebar', 'chat-card', 'standalone-url']);
export type AppSurface = z.infer<typeof AppSurfaceSchema>;

export const AppStorageScopeSchema = z.enum(['per-user', 'per-workspace']);
export type AppStorageScope = z.infer<typeof AppStorageScopeSchema>;

export const ExternalShareWriteModeSchema = z.enum(['none', 'append-only', 'read-write']);
export type ExternalShareWriteMode = z.infer<typeof ExternalShareWriteModeSchema>;

export const AiModelTierSchema = z.enum(['fast', 'standard', 'expert', 'reasoning']);
export type AiModelTier = z.infer<typeof AiModelTierSchema>;

export const AppCapabilitiesSchema = z.object({
  kvStorage: z
    .object({
      scope: AppStorageScopeSchema,
      maxMb: z.number().positive(),
    })
    .optional(),
  records: z
    .object({
      collections: z.array(z.string().min(1)),
      scope: AppStorageScopeSchema,
      externalShareWriteMode: ExternalShareWriteModeSchema.default('none'),
      maxMb: z.number().positive(),
    })
    .optional(),
  files: z
    .object({
      scope: AppStorageScopeSchema,
      maxFileMb: z.number().positive(),
      maxTotalMb: z.number().positive(),
    })
    .optional(),
  knowledgeBase: z
    .object({
      mode: z.enum(['none', 'dedicated', 'mounted']),
      maxMb: z.number().nonnegative().default(0),
      allowRuntimeUpload: z.boolean().default(false),
      mountedReadonlyKbSlugs: z.array(z.string().min(1)).default([]),
    })
    .optional(),
  aiCompletion: z
    .object({
      allowedTiers: z.array(AiModelTierSchema),
    })
    .optional(),
  workflows: z.array(z.string().min(1)).default([]),
  mcpTools: z.array(z.string().min(1)).default([]),
  networkDomains: z.array(z.string().min(1)).default([]),
});
export type AppCapabilities = z.infer<typeof AppCapabilitiesSchema>;

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export const RakkoAppManifestSchema = z.object({
  manifestVersion: z.literal(1),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, 'Invalid app slug'),
  name: z.string().min(1),
  version: z.string().regex(SEMVER_RE, 'Must be valid SemVer'),
  description: z.string().optional(),
  entry: z.string().min(1),
  icon: z.string().min(1).optional(),
  surfaces: z.array(AppSurfaceSchema).min(1),
  minHostVersion: z.string().regex(SEMVER_RE).optional(),
  capabilities: AppCapabilitiesSchema.default({}),
});
export type RakkoAppManifest = z.infer<typeof RakkoAppManifestSchema>;
