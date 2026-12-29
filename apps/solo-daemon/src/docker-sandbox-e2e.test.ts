import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProviderRouteSpec } from '@rakko/service-model-gateway';
import { evaluateToolPermission } from '@rakko/service-session-runtime';
import { probeDockerAvailability } from '@rakko/service-workspace-node';
import { createSoloDaemon } from './daemon.js';

function initTempGitRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-docker-e2e-repo-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@rakko.dev'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Rakko Test'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Docker E2E Repo\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Sandbox Rule\nKeep outputs concise.\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

describe('Docker Sandbox Pi Execution & SEC-01 Container Bridge (Stage A1)', () => {
  it('SEC-01: restricts host.docker.internal strictly to non-browser sessionToken POST callbacks and enforces /workspace boundary', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-sec01-docker-'));
    const daemon = await createSoloDaemon({ dataDir: tmpDir });
    const ctx = daemon.db.createRequestContext('tr_docker_sec01');

    try {
      const session = await daemon.sessionRuntime.createSession(ctx, {
        title: 'Docker SEC-01 Session',
        harness: 'pi',
        workspaceDriver: 'docker_sandbox',
        workingDir: tmpDir,
        permissionMode: 'workspace-write',
      });
      const { sessionToken } = await daemon.modelGateway.issueSessionToken(ctx, {
        sessionId: session.id,
        allowedGroups: ['standard'],
      });

      const sendRaw = (opts: { method: string; reqPath: string; headers: Record<string, string>; body?: string }) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: daemon.port,
              method: opts.method,
              path: opts.reqPath,
              headers: opts.headers,
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c) => chunks.push(Buffer.from(c)));
              res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
            },
          );
          req.on('error', reject);
          if (opts.body) req.write(opts.body);
          req.end();
        });

      // 1. host.docker.internal MUST be rejected (403) on /healthz, /api/context, or without sessionToken, or with browser Origin
      const h1 = await sendRaw({ method: 'GET', reqPath: '/healthz', headers: { host: `host.docker.internal:${daemon.port}` } });
      expect(h1.status).toBe(403);

      const h2 = await sendRaw({
        method: 'GET',
        reqPath: '/api/context',
        headers: { host: `host.docker.internal:${daemon.port}`, authorization: `Bearer ${daemon.localAccessToken}` },
      });
      expect(h2.status).toBe(403);

      const h3 = await sendRaw({
        method: 'POST',
        reqPath: '/policy/check',
        headers: { host: `host.docker.internal:${daemon.port}`, 'content-type': 'application/json' },
        body: JSON.stringify({ toolName: 'read', input: { path: '/workspace/README.md' } }),
      });
      expect(h3.status).toBe(403);

      const h4 = await sendRaw({
        method: 'POST',
        reqPath: '/policy/check',
        headers: {
          host: `host.docker.internal:${daemon.port}`,
          origin: 'https://evil.example',
          'x-rakko-session-token': sessionToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ toolName: 'read', input: { path: '/workspace/README.md' } }),
      });
      expect(h4.status).toBe(403);

      // 2. Non-browser POST with valid x-rakko-session-token on allowed callback path succeeds and maps /workspace boundary cleanly
      const okCheck = await sendRaw({
        method: 'POST',
        reqPath: '/policy/check',
        headers: {
          host: `host.docker.internal:${daemon.port}`,
          'x-rakko-session-token': sessionToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ toolName: 'write', input: { path: '/workspace/src/app.ts' } }),
      });
      expect(okCheck.status).toBe(200);
      expect(JSON.parse(okCheck.body)).toEqual({ allow: true });

      // 3. Container path policy allows /workspace/* and blocks /etc/passwd & ../escape
      expect(
        evaluateToolPermission({
          permissionMode: 'workspace-write',
          workingDir: tmpDir,
          toolName: 'write',
          input: { path: '/workspace/nested/file.ts' },
          isIsolatedSandbox: true,
          containerWorkspaceDir: '/workspace',
        }),
      ).toMatchObject({ decision: 'allow' });

      expect(
        evaluateToolPermission({
          permissionMode: 'workspace-write',
          workingDir: tmpDir,
          toolName: 'read',
          input: { path: '/etc/passwd' },
          isIsolatedSandbox: true,
          containerWorkspaceDir: '/workspace',
        }),
      ).toMatchObject({ decision: 'require_approval', riskLevel: 'critical' });

      expect(
        evaluateToolPermission({
          permissionMode: 'workspace-write',
          workingDir: tmpDir,
          toolName: 'write',
          input: { path: '/tmp/outside.txt' },
          isIsolatedSandbox: true,
          containerWorkspaceDir: '/workspace',
        }),
      ).toMatchObject({ decision: 'require_approval', riskLevel: 'high' });
    } finally {
      await daemon.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  const dockerStatus = probeDockerAvailability(true);
  it.runIf(dockerStatus.available)(
    'L4 Live Docker E2E: runs real Pi inside hardened Linux container, proxies via host.docker.internal with zero key leak, commits inside container, merges to host repo, and leaves zero orphan containers',
    async () => {
      const originRepo = initTempGitRepo();
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-docker-e2e-data-'));
      let requestCount = 0;
      let sawSystemAppendix = false;
      let sawAuthHeader = '';

      const mockLlm = http.createServer(async (req, res) => {
        sawAuthHeader = req.headers.authorization ?? '';
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (rawBody.includes('Keep outputs concise.')) sawSystemAppendix = true;
        requestCount += 1;

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        if (requestCount === 1) {
          // Instruct Pi inside Linux container to execute bash: record Linux OS proof, verify zero upstream key, and commit inside /workspace
          const bashArgs = JSON.stringify({
            command:
              'uname -s > /workspace/docker-proof.txt && test -z "$OPENAI_API_KEY" && git config user.email "pi@rakko.dev" && git config user.name "Pi Docker" && git add docker-proof.txt && git commit -m "add linux proof" && git status --short',
          });
          res.write(
            `data: ${JSON.stringify({
              id: 'cmpl_docker_1',
              object: 'chat.completion.chunk',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [{ index: 0, id: 'call_bash_1', type: 'function', function: { name: 'bash', arguments: bashArgs } }],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: 'cmpl_docker_1',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
              usage: { prompt_tokens: 800, completion_tokens: 150 },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl_docker_2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'Verified inside Linux Docker sandbox.' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'cmpl_docker_2',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 900, completion_tokens: 80 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });

      await new Promise<void>((resolve) => mockLlm.listen(0, '127.0.0.1', resolve));
      const { port: llmPort } = mockLlm.address() as AddressInfo;

      const route: ProviderRouteSpec = {
        providerId: 'mock-docker-e2e',
        protocol: 'openai-chat',
        baseUrl: `http://127.0.0.1:${llmPort}/v1`,
        apiKey: 'sk-host-only-secret-never-in-container',
        modelId: 'mock-docker-model',
        inputMicrosPer1k: 1000,
        outputMicrosPer1k: 2000,
      };

      const daemon = await createSoloDaemon({
        dataDir,
        modelRoutes: { fast: [route], standard: [route], expert: [route], 'vision-cua': [route] },
      });
      const ctx = daemon.db.createRequestContext('tr_docker_live');
      let preparedWorktreeId: string | undefined;
      let launchedContainerId: string | undefined;

      try {
        const prepared = await daemon.workspaceNode.prepareWorkspaceRun(ctx, {
          workingDir: originRepo,
          driver: 'docker_sandbox',
          useWorktree: true,
          workerLabel: 'pi',
        });
        preparedWorktreeId = prepared.worktreeId;
        launchedContainerId = prepared.containerId;
        expect(prepared.driver).toBe('docker_sandbox');
        expect(prepared.isolated).toBe(true);
        expect(prepared.containerId).toBeTruthy();
        expect(prepared.worktreeId).toBeTruthy();

        // Inspect hardened container limits & tenant labels
        const inspectRaw = execFileSync(
          'docker',
          ['inspect', '--format', '{{.HostConfig.NanoCpus}}|{{.HostConfig.Memory}}|{{.HostConfig.PidsLimit}}|{{index .Config.Labels "rakko.managed"}}|{{index .Config.Labels "rakko.org"}}', prepared.containerId!],
          { encoding: 'utf8' },
        ).trim();
        expect(inspectRaw).toContain(`|true|${ctx.orgId}`);

        const session = await daemon.sessionRuntime.createSession(ctx, {
          title: 'Live Docker Pi Session',
          harness: 'pi',
          modelGroup: 'standard',
          workspaceDriver: 'docker_sandbox',
          workingDir: prepared.workingDir,
          ...(prepared.worktreeId ? { worktreeId: prepared.worktreeId } : {}),
          ...(prepared.containerId ? { sandboxContainerId: prepared.containerId } : {}),
          ...(prepared.containerAgentDir ? { sandboxAgentDir: prepared.containerAgentDir } : {}),
          permissionMode: 'workspace-write',
        });

        const turn = await daemon.sessionRuntime.sendTurn(ctx, {
          sessionId: session.id,
          prompt: 'Run linux proof and commit inside sandbox',
        });

        expect(turn.text).toContain('Verified inside Linux Docker sandbox.');
        expect(requestCount).toBe(2);
        expect(sawAuthHeader).toBe('Bearer sk-host-only-secret-never-in-container');
        expect(sawSystemAppendix).toBe(true);

        // Verify code ACTUALLY executed inside Linux container (uname -s === Linux)
        const proofFile = path.join(prepared.workingDir, 'docker-proof.txt');
        expect(fs.existsSync(proofFile)).toBe(true);
        expect(fs.readFileSync(proofFile, 'utf8').trim()).toBe('Linux');

        // Verify micro-USD usage ledger settled cleanly
        const ledger = await daemon.modelGateway.queryUsageLedger(ctx, { limit: 10 });
        expect(ledger.length).toBeGreaterThanOrEqual(2);

        // Merge commits from self-contained Docker sandbox back into host Windows originRepo
        const merged = await daemon.workspaceNode.mergeWorktree(ctx, {
          worktreeId: prepared.worktreeId!,
          targetBranch: 'main',
          strategy: 'merge',
        });
        expect(merged.merged).toBe(true);
        expect(fs.readFileSync(path.join(originRepo, 'docker-proof.txt'), 'utf8').trim()).toBe('Linux');

        // Cleanup worktree -> container MUST be destroyed cleanly
        await daemon.workspaceNode.removeWorktree(ctx, { worktreeId: prepared.worktreeId!, deleteBranch: true });
        preparedWorktreeId = undefined;
        const stillExists = execFileSync('docker', ['ps', '-aq', '--filter', `id=${launchedContainerId!}`], {
          encoding: 'utf8',
        }).trim();
        expect(stillExists).toBe('');
      } finally {
        if (preparedWorktreeId) {
          await daemon.workspaceNode.removeWorktree(ctx, { worktreeId: preparedWorktreeId, deleteBranch: true }).catch(() => {});
        }
        await daemon.close();
        await new Promise<void>((resolve) => mockLlm.close(() => resolve()));
        fs.rmSync(originRepo, { recursive: true, force: true });
        fs.rmSync(dataDir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
