import type { PermissionMode, ReasoningEffort, RuntimeKind, TurnImageAttachment } from '@rakko/contracts';

export interface AdapterCapabilities {
  supportsSteer: boolean;
  supportsResume: boolean;
  supportsNativeMcp: boolean;
  supportsPolicyHook: boolean;
  supportsCompact?: boolean;
}

export interface AdapterSessionStats {
  inputTokens: number;
  outputTokens: number;
  contextTokens: number;
  contextWindow: number;
  messageCount: number;
}

export interface McpEndpointSpec {
  name: string;
  transport: 'stdio' | 'http';
  url?: string;
  command?: string;
  args?: string[];
  headers?: Record<string, string>;
}

export interface DockerSandboxExecConfig {
  containerId: string;
  hostAgentDir: string;
  containerWorkspaceDir: string;
  containerAgentDir: string;
  containerPiCliPath: string;
}

export interface StartAdapterSessionInput {
  sessionId: string;
  workingDir: string;
  modelRef: { providerId: string; modelId: string };
  reasoningEffort?: ReasoningEffort;
  permissionMode: PermissionMode;
  systemAppendix?: string;
  mcpEndpoints?: McpEndpointSpec[];
  proxyAuth?: { baseUrl: string; sessionToken: string };
  policyEndpointUrl?: string;
  forgeEndpointUrl?: string;
  questionEndpointUrl?: string;
  kmEndpointUrl?: string;
  orcaEndpointUrl?: string;
  orcaRole?: 'lead' | 'worker';
  copilotEndpointUrl?: string;
  cuaEndpointUrl?: string;
  dockerSandbox?: DockerSandboxExecConfig;
  resumeNativeSessionId?: string;
  startupSignal?: AbortSignal;
}

export type CanonicalAgentEvent =
  | { type: 'turn.started'; turnId: string; dispatchEpoch?: number }
  | { type: 'assistant.thinking.delta'; turnId: string; text: string }
  | { type: 'assistant.text.delta'; turnId: string; text: string }
  | { type: 'tool.call.started'; turnId: string; toolCallId: string; toolName: string; input: unknown }
  | { type: 'tool.call.completed'; turnId: string; toolCallId: string; toolName: string; ok: boolean; output?: unknown; errorCode?: string }
  | { type: 'approval.requested'; approvalId: string; toolName: string; riskLevel: 'low' | 'medium' | 'high' | 'critical'; reason: string }
  | { type: 'approval.resolved'; approvalId: string; decision: 'approved' | 'denied'; reason?: string }
  | { type: 'question.async.created'; questionId: string; prompt: string; options?: string[] }
  | { type: 'question.async.answered'; questionId: string; answer: string }
  | { type: 'usage.reported'; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; costMicros: number }
  | { type: 'turn.completed'; turnId: string; dispatchEpoch?: number; text: string }
  | { type: 'turn.interrupted'; turnId: string; dispatchEpoch?: number; reason?: string }
  | { type: 'turn.failed'; turnId: string; dispatchEpoch?: number; errorCode: string; message: string }
  | { type: 'session.handover.completed'; fromHarness: RuntimeKind; toHarness: RuntimeKind; atSeq: number; layer2Degraded: boolean };

export interface AdapterSessionHandle {
  readonly sessionId: string;
  readonly harness: RuntimeKind;
  readonly nativeSessionId?: string | undefined;
  sendTurn(
    turnId: string,
    prompt: string,
    onEvent: (event: CanonicalAgentEvent) => void,
    opts?: { dispatchEpoch?: number; images?: TurnImageAttachment[] },
  ): Promise<void>;
  steer?(message: string): Promise<{ accepted: boolean; reason?: string }>;
  compact?(customInstructions?: string): Promise<{ compacted: boolean; summary?: string }>;
  getStats?(): Promise<AdapterSessionStats>;
  interrupt(): Promise<void>;
  close(): Promise<void>;
}

export interface AgentAdapter {
  readonly kind: RuntimeKind;
  readonly capabilities: AdapterCapabilities;
  startSession(input: StartAdapterSessionInput): Promise<AdapterSessionHandle>;
}

export class AgentStartupStoppedError extends Error {
  constructor(message = 'Agent startup aborted by startupSignal') {
    super(message);
    this.name = 'AgentStartupStoppedError';
  }
}
