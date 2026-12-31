import type { RequestContext } from './context.js';

export type PortMethod<TInput = unknown, TOutput = unknown> = (
  ctx: RequestContext,
  input: TInput,
) => Promise<TOutput>;

export const SERVICE_NAMES = [
  'identity-team',
  'model-gateway',
  'knowledge-memory',
  'workspace-node',
  'cua-sandbox',
  'session-runtime',
  'orca-coordinator',
  'workflow-orchestrator',
  'app-hosting',
  'orchestration-bridge',
] as const;

export type ServiceName = (typeof SERVICE_NAMES)[number];

export interface IdentityTeamPort {
  resolveContext: PortMethod;
  checkPermission: PortMethod;
  checkNodeAccess: PortMethod;
  crudTeammate: PortMethod;
  upsertTeammate: PortMethod;
  listTeammates: PortMethod;
  searchTeammates: PortMethod;
  getTeammate: PortMethod;
  deleteTeammate: PortMethod;
  bindProjectTeammate: PortMethod;
  listProjectTeammates: PortMethod;
  unbindProjectTeammate: PortMethod;
  crudTeamBlueprint: PortMethod;
  upsertTeamBlueprint: PortMethod;
  listTeamBlueprints: PortMethod;
  getTeamBlueprint: PortMethod;
  deleteTeamBlueprint: PortMethod;
  acquireControlLease: PortMethod;
  renewControlLease: PortMethod;
  releaseControlLease: PortMethod;
  forceTakeoverLease: PortMethod;
  setBudgetPolicy: PortMethod;
  appendAuditLog: PortMethod;
}

export interface ModelGatewayPort {
  issueSessionToken: PortMethod;
  revokeSessionToken: PortMethod;
  registerRunBudget: PortMethod;
  setBudgetLimit: PortMethod;
  getBudgetStatus: PortMethod;
  listRoutes: PortMethod;
  saveProviderConfig: PortMethod;
  listProviderConfigs: PortMethod;
  deleteProviderConfig: PortMethod;
  testProviderConnection: PortMethod;
  fetchProviderModels: PortMethod;
  createProviderShare: PortMethod;
  revokeProviderShare: PortMethod;
  listReceivedShares: PortMethod;
  complete: PortMethod;
  stream: PortMethod;
  recordPassthroughUsage: PortMethod;
  queryUsageLedger: PortMethod;
}

export interface KnowledgeMemoryPort {
  getPromptMemoryIndex: PortMethod;
  memoryList: PortMethod;
  memoryRead: PortMethod;
  memorySearch: PortMethod;
  memoryWrite: PortMethod;
  memoryDelete: PortMethod;
  memoryConsolidate: PortMethod;
  assetPut: PortMethod;
  assetGet: PortMethod;
  assetList: PortMethod;
  assetDelete: PortMethod;
  contextArchive: PortMethod;
  contextList: PortMethod;
  contextSearch: PortMethod;
  kbCreate: PortMethod;
  kbList: PortMethod;
  kbUploadDoc: PortMethod;
  kbListDocs: PortMethod;
  kbDeleteDoc: PortMethod;
  kbSearch: PortMethod;
  wikiEnsureIndex: PortMethod;
  wikiList: PortMethod;
  wikiRead: PortMethod;
  wikiWrite: PortMethod;
  wikiDelete: PortMethod;
  wikiSearch: PortMethod;
  wikiLog: PortMethod;
  wikiLint: PortMethod;
  wikiGetPromptIndex: PortMethod;
  wikiExportToDir: PortMethod;
  wikiIngestRaw: PortMethod;
  wikiSearchAcrossProjects: PortMethod;
  wikiReadCrossProject: PortMethod;
  wikiArchiveProject: PortMethod;
  wikiHistory: PortMethod;
  wikiReadVersion: PortMethod;
  wikiDiff: PortMethod;
  wikiRevert: PortMethod;
  contextSnapshotCreate: PortMethod;
  contextSnapshotList: PortMethod;
  contextSnapshotGet: PortMethod;
  contextSnapshotDiff: PortMethod;
  projectContextLocate: PortMethod;
  wikiGetGraphSnapshot: PortMethod;
  wikiGetNeighbors: PortMethod;
  vaultList: PortMethod;
  vaultCreate: PortMethod;
  vaultUpdate: PortMethod;
  vaultDelete: PortMethod;
  vaultInboxSummary: PortMethod;
  listSkills: PortMethod;
  loadSkill: PortMethod;
  saveWorkspaceSkill: PortMethod;
  deleteWorkspaceSkill: PortMethod;
  setProjectTrust: PortMethod;
  listTrustedProjects: PortMethod;
  mcpRegister: PortMethod;
  mcpListServers: PortMethod;
  mcpDeleteServer: PortMethod;
  mcpSyncTools: PortMethod;
  mcpListTools: PortMethod;
  mcpDescribeTool: PortMethod;
  mcpCallTool: PortMethod;
  mcpApproveDrift: PortMethod;
  scheduleCrud: PortMethod;
  scheduleUpsert: PortMethod;
  scheduleList: PortMethod;
  scheduleDelete: PortMethod;
  scheduleToggle: PortMethod;
  scheduleListRuns: PortMethod;
  scheduleTriggerManual: PortMethod;
  scheduleTriggerWebhook: PortMethod;
}

export interface WorkspaceNodePort {
  createPairing: PortMethod;
  registerNode: PortMethod;
  discoverLanPeers: PortMethod;
  listNodes: PortMethod;
  revokeNode: PortMethod;
  createShareGrant: PortMethod;
  revokeShareGrant: PortMethod;
  resolveDelegatedRoute: PortMethod;
  listProjects: PortMethod;
  registerProject: PortMethod;
  updateProject: PortMethod;
  removeProject: PortMethod;
  getDriverCapabilities: PortMethod;
  prepareWorkspaceRun: PortMethod;
  listDirectory: PortMethod;
  readFilePreview: PortMethod;
  createWorktree: PortMethod;
  getWorktreeDiff: PortMethod;
  revertFile: PortMethod;
  mergeWorktree: PortMethod;
  removeWorktree: PortMethod;
  createWorkspaceSnapshot: PortMethod;
  restoreWorkspaceSnapshot: PortMethod;
  openPty: PortMethod;
  checkRemoteProcessAlive: PortMethod;
}

export interface CuaSandboxPort {
  allocateTarget: PortMethod;
  releaseTarget: PortMethod;
  observe: PortMethod;
  executeAction: PortMethod;
  requestHumanTakeover: PortMethod;
  resumeFromTakeover: PortMethod;
  listTimelineSteps: PortMethod;
  attachNoVnc: PortMethod;
  gcOrphanContainers: PortMethod;
}

export interface SessionRuntimePort {
  createSession: PortMethod;
  getSession: PortMethod;
  updateSession: PortMethod;
  deleteSession: PortMethod;
  listSessions: PortMethod;
  getSessionRunState: PortMethod;
  getSessionStats: PortMethod;
  getWorkLedger: PortMethod;
  compactSession: PortMethod;
  sendTurn: PortMethod;
  enqueueTurn: PortMethod;
  listQueuedTurns: PortMethod;
  updateQueuedTurn: PortMethod;
  cancelQueuedTurn: PortMethod;
  promoteQueuedTurnToSteer: PortMethod;
  steerTurn: PortMethod;
  interruptTurn: PortMethod;
  idleReleaseSession: PortMethod;
  closeSession: PortMethod;
  switchHarnessHandover: PortMethod;
  listCheckpoints: PortMethod;
  rewindToCheckpoint: PortMethod;
  appendEvent: PortMethod;
  listEvents: PortMethod;
  searchEvents: PortMethod;
  resolveApproval: PortMethod;
  askAsyncQuestion: PortMethod;
  answerAsyncQuestion: PortMethod;
  listRuntimeVersions: PortMethod;
  setActiveRuntimeVersion: PortMethod;
  rollbackRuntimeVersion: PortMethod;
}

export interface OrcaCoordinatorPort {
  startTeam: PortMethod;
  getTeam: PortMethod;
  getTeamByLeadSession: PortMethod;
  listTeams: PortMethod;
  endTeam: PortMethod;
  createWorkers: PortMethod;
  listWorkers: PortMethod;
  switchFocus: PortMethod;
  updateWorker: PortMethod;
  setWorkerRuntime: PortMethod;
  idleWorker: PortMethod;
  archiveWorker: PortMethod;
  sendToWorker: PortMethod;
  interruptWorker: PortMethod;
  waitForBatch: PortMethod;
  readReport: PortMethod;
  sendToLead: PortMethod;
  boardCreateTasks: PortMethod;
  boardUpdateTask: PortMethod;
  boardListTasks: PortMethod;
  queueGet: PortMethod;
  queueUpdate: PortMethod;
  queueMerge: PortMethod;
  queueCancel: PortMethod;
  queueMove: PortMethod;
  queueHold: PortMethod;
  queueRelease: PortMethod;
  queueSteer: PortMethod;
  setWorkerQueuePaused: PortMethod;
  recordHumanIntervention: PortMethod;
  listSavedTeams: PortMethod;
  saveTeam: PortMethod;
  deleteSavedTeam: PortMethod;
}

export interface WorkflowOrchestratorPort {
  registerDifyApp: PortMethod;
  listDifyApps: PortMethod;
  saveWorkflow: PortMethod;
  listWorkflows: PortMethod;
  getWorkflow: PortMethod;
  deleteWorkflow: PortMethod;
  publishWorkflow: PortMethod;
  validateWorkflow: PortMethod;
  setDefaultVersion: PortMethod;
  listWorkflowVersions: PortMethod;
  rollbackWorkflowVersion: PortMethod;
  bindWorkflowToProject: PortMethod;
  unbindWorkflowFromProject: PortMethod;
  listProjectWorkflowBindings: PortMethod;
  configureShadowRun: PortMethod;
  startRun: PortMethod;
  startTestRun: PortMethod;
  runSingleNode: PortMethod;
  getRun: PortMethod;
  getGateReviewEvidence: PortMethod;
  listRuns: PortMethod;
  cancelRun: PortMethod;
  resumeRun: PortMethod;
  resolveHumanGate: PortMethod;
  rejectToNode: PortMethod;
  replayFromNode: PortMethod;
  bindWorkspaceRun: PortMethod;
  ingestExternalUsage: PortMethod;
}

export interface AppHostingPort {
  ensureDefaultSpace: PortMethod;
  listSpaces: PortMethod;
  saveSpace: PortMethod;
  saveGitProvider: PortMethod;
  listGitProviders: PortMethod;
  deleteGitProvider: PortMethod;
  testGitProvider: PortMethod;
  createSpaceApp: PortMethod;
  listGitBindings: PortMethod;
  syncAppNow: PortMethod;
  toggleAutoSync: PortMethod;
  validateManifest: PortMethod;
  packRelease: PortMethod;
  forgePackDraft: PortMethod;
  listApps: PortMethod;
  listReleases: PortMethod;
  promoteChannel: PortMethod;
  rollbackChannel: PortMethod;
  approveRelease: PortMethod;
  suspendApp: PortMethod;
  installApp: PortMethod;
  listInstalls: PortMethod;
  upgradeInstall: PortMethod;
  uninstallApp: PortMethod;
  createShareLink: PortMethod;
  listShareLinks: PortMethod;
  revokeShareLink: PortMethod;
  kvOp: PortMethod;
  recordsOp: PortMethod;
  filesOp: PortMethod;
  exportBundle: PortMethod;
  importBundle: PortMethod;
}

/** Acyclic bridge injected by assembly shell to decouple orca-coordinator <-> workflow-orchestrator. */
export interface OrchestrationBridgePort {
  invokeWorkflowFromOrca: PortMethod<{ slug: string; inputs: Record<string, unknown> }, { runId: string }>;
  invokeOrcaFromWorkflow: PortMethod<
    { blueprintSlug: string; goal: string; initialTasks?: unknown[] },
    { teamId: string }
  >;
}

export interface ServicePortMap {
  'identity-team': IdentityTeamPort;
  'model-gateway': ModelGatewayPort;
  'knowledge-memory': KnowledgeMemoryPort;
  'workspace-node': WorkspaceNodePort;
  'cua-sandbox': CuaSandboxPort;
  'session-runtime': SessionRuntimePort;
  'orca-coordinator': OrcaCoordinatorPort;
  'workflow-orchestrator': WorkflowOrchestratorPort;
  'app-hosting': AppHostingPort;
  'orchestration-bridge': OrchestrationBridgePort;
}
