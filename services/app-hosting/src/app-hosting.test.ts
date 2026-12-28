import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPrefixedId, ID_PREFIXES, type RequestContext } from '@rakko/contracts';
import { HttpRpcTransport } from '@rakko/service-kit';
import { encodeZip, packFilesToRakko, unpackAndVerifyRakko } from './bundle/rakko-zip.js';
import { AppHostingRepository } from './db/repository.js';
import { createAppHostingService } from './domain/service.js';
import { startAppHostingServer } from './server.js';

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    traceId: 'trc_app_test',
    orgId: createPrefixedId(ID_PREFIXES.organization),
    workspaceId: 'ws_01TESTWORKSPACE000000000000',
    actorUserId: 'usr_01TESTUSERA000000000000000',
    actorRole: 'owner',
    ...overrides,
  };
}

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-app-hosting-test-'));
  const repo = new AppHostingRepository(':memory:');
  const svc = createAppHostingService({
    repository: repo,
    artifactsRoot: path.join(dir, 'artifacts'),
    appDataRoot: path.join(dir, 'app-data'),
    tokenSecret: 'test-token-secret-32-bytes-minimum',
  });
  return {
    dir,
    svc,
    cleanup: async () => {
      await svc.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const BASE_MANIFEST = {
  manifestVersion: 1 as const,
  slug: 'invoice-helper',
  name: 'Invoice Helper',
  version: '1.0.0',
  entry: 'index.html',
  surfaces: ['sidebar', 'chat-card', 'standalone-url'] as const,
  capabilities: {
    kvStorage: { scope: 'per-user' as const, maxMb: 0.001 },
    records: {
      collections: ['invoices'],
      scope: 'per-workspace' as const,
      externalShareWriteMode: 'append-only' as const,
      maxMb: 0.01,
    },
    files: { scope: 'per-workspace' as const, maxFileMb: 0.001, maxTotalMb: 0.002 },
    knowledgeBase: {
      mode: 'dedicated' as const,
      maxMb: 10,
      allowRuntimeUpload: true,
      mountedReadonlyKbSlugs: ['finance-policy'],
    },
    aiCompletion: { allowedTiers: ['fast'] as Array<'fast' | 'standard' | 'expert' | 'reasoning'> },
    workflows: ['invoice-audit'],
    mcpTools: ['docs.parse_pdf'],
    networkDomains: [] as string[],
  },
};

const BASE_HTML = '<!doctype html><html><head><title>App</title></head><body><h1>Hello</h1></body></html>';

describe('@rakko/service-app-hosting (M4-03 · APP-01..10 / SVC-05)', () => {
  it('APP-01: rejects traversal, symlinks, disallowed extensions, oversized bundles, and tampered CHECKSUMS.sha256', async () => {
    // 1. Path traversal in ZIP
    const traversalZip = encodeZip([{ name: '../evil.html', data: Buffer.from('x') }]);
    expect(() => unpackAndVerifyRakko(traversalZip)).toThrow(/Path traversal/);

    // 2. Symlink inside ZIP (Unix mode 0o120777)
    const symlinkZip = encodeZip([
      { name: 'dist/link.html', data: Buffer.from('/etc/passwd'), unixMode: 0o120777 },
    ]);
    expect(() => unpackAndVerifyRakko(symlinkZip)).toThrow(/Symlink/);

    // 3. Disallowed file extension
    expect(() =>
      packFilesToRakko(BASE_MANIFEST, new Map([['index.html', Buffer.from(BASE_HTML)], ['run.exe', Buffer.from('MZ')]])),
    ).toThrow(/Disallowed static file extension/);

    // 4. Oversized bundle guard
    expect(() =>
      packFilesToRakko(
        BASE_MANIFEST,
        new Map([['index.html', Buffer.from('A'.repeat(2048))]]),
        { maxTotalBytes: 1024 },
      ),
    ).toThrow(/exceeds max bundle size/);

    // 5. Tampered CHECKSUMS.sha256
    const packed = packFilesToRakko(BASE_MANIFEST, new Map([['index.html', Buffer.from(BASE_HTML)]]));
    const tamperedZip = encodeZip([
      { name: 'rakko.app.json', data: Buffer.from(JSON.stringify(BASE_MANIFEST)) },
      { name: 'dist/index.html', data: Buffer.from('<h1>TAMPERED</h1>') },
      { name: 'CHECKSUMS.sha256', data: Buffer.from(packed.checksumsText) },
    ]);
    expect(() => unpackAndVerifyRakko(tamperedZip)).toThrow(/CHECKSUMS\.sha256 mismatch/);

    // 6. Valid export/import + Pre-flight report
    const env = makeTempEnv();
    try {
      const ctx = makeCtx();
      const preflight = await env.svc.validateManifest(ctx, {
        manifest: BASE_MANIFEST,
        files: { 'index.html': BASE_HTML },
      });
      expect(preflight.valid).toBe(true);
      expect(preflight.fileCount).toBe(1);

      const { release } = await env.svc.packRelease(ctx, {
        manifest: BASE_MANIFEST,
        files: { 'index.html': BASE_HTML },
        channel: 'stable',
      });
      const exported = await env.svc.exportBundle(ctx, { releaseId: release.id });
      expect(exported.filename).toBe('invoice-helper-1.0.0.rakko');
      expect(exported.packageSha256).toBe(release.packageSha256);

      // Re-importing same version into a different workspace works and validates checksums
      const otherCtx = makeCtx({ workspaceId: 'ws_01OTHERWORKSPACE00000000000' });
      const imported = await env.svc.importBundle(otherCtx, { archiveBase64: exported.archiveBase64 });
      expect(imported.release.packageSha256).toBe(release.packageSha256);
      expect(imported.preflight.valid).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  it('APP-02 / APP-03 / APP-04: enforces immutable SemVer, rollback, 8-dim permission re-approval, and agent forge boundary', async () => {
    const env = makeTempEnv();
    try {
      const ctx = makeCtx();
      // Local directory devDraftReload + immutable stable check
      const localAppDir = path.join(env.dir, 'local-app');
      fs.mkdirSync(localAppDir, { recursive: true });
      fs.writeFileSync(path.join(localAppDir, 'rakko.app.json'), JSON.stringify(BASE_MANIFEST), 'utf8');
      fs.writeFileSync(path.join(localAppDir, 'index.html'), BASE_HTML, 'utf8');

      // APP-04: Agent forge forbidden from pushing to stable or auto-approving
      await expect(
        env.svc.forgePackDraft(ctx, { sourceDir: localAppDir, targetChannel: 'stable' }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        env.svc.forgePackDraft(ctx, { sourceDir: localAppDir, targetChannel: 'draft', autoApprove: true }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Agent forge to draft succeeds
      const forged = await env.svc.forgePackDraft(ctx, { sourceDir: localAppDir, targetChannel: 'draft' });
      expect(forged.app.channels.draft).toBe('1.0.0');

      // devDraftReload refreshes draft in-place when files change
      fs.writeFileSync(path.join(localAppDir, 'index.html'), `${BASE_HTML}<!-- v2 -->`, 'utf8');
      const reloaded = await env.svc.forgePackDraft(ctx, {
        sourceDir: localAppDir,
        targetChannel: 'draft',
        devDraftReload: true,
      });
      expect(reloaded.release.packageSha256).not.toBe(forged.release.packageSha256);

      // Promote to stable -> now immutable, re-publishing 1.0.0 fails ALREADY_EXISTS
      await env.svc.promoteChannel(ctx, { appId: forged.app.id, version: '1.0.0', channel: 'stable' });
      await expect(
        env.svc.packRelease(ctx, { sourceDir: localAppDir, channel: 'stable' }),
      ).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });

      // Install 1.0.0
      const install = await env.svc.installApp(ctx, { appId: forged.app.id, channel: 'stable', pinnedToSidebar: true });
      expect(install.installedVersion).toBe('1.0.0');

      // Publish 1.0.1 with identical capabilities -> smooth upgrade!
      await env.svc.packRelease(ctx, {
        manifest: { ...BASE_MANIFEST, version: '1.0.1' },
        files: { 'index.html': `${BASE_HTML}<!-- patch -->` },
        channel: 'stable',
      });
      const smooth = await env.svc.upgradeInstall(ctx, { installId: install.id });
      expect(smooth.installedVersion).toBe('1.0.1');

      // APP-02: Rollback stable channel back to 1.0.0
      const rolled = await env.svc.rollbackChannel(ctx, {
        appId: forged.app.id,
        channel: 'stable',
        targetVersion: '1.0.0',
      });
      expect(rolled.channels.stable).toBe('1.0.0');

      // APP-03: Publish 1.1.0 with expanded networkDomains & AI tier -> upgrade frozen until re-approved
      await env.svc.packRelease(ctx, {
        manifest: {
          ...BASE_MANIFEST,
          version: '1.1.0',
          capabilities: {
            ...BASE_MANIFEST.capabilities,
            aiCompletion: { allowedTiers: ['fast', 'expert'] },
            networkDomains: ['api.stripe.com'],
          },
        },
        files: { 'index.html': BASE_HTML },
        channel: 'stable',
      });

      await expect(env.svc.upgradeInstall(ctx, { installId: install.id })).rejects.toMatchObject({
        code: 'PERMISSION_REAPPROVAL_REQUIRED',
      });
      // Old version still active
      expect((await env.svc.listInstalls(ctx))[0]?.installedVersion).toBe('1.0.1');

      // Explicit human approval applies upgrade
      const upgraded = await env.svc.upgradeInstall(ctx, { installId: install.id, approveEscalations: true });
      expect(upgraded.installedVersion).toBe('1.1.0');
      expect(upgraded.approvedCapabilities.networkDomains).toContain('api.stripe.com');
    } finally {
      await env.cleanup();
    }
  });

  it('APP-05: generates strict dynamic CSP (embedded connect-src none) and auto-injects /_rakko/bridge.js', async () => {
    const env = makeTempEnv();
    try {
      const ctx = makeCtx();
      const { release } = await env.svc.packRelease(ctx, {
        manifest: BASE_MANIFEST,
        files: { 'index.html': BASE_HTML },
        channel: 'stable',
      });

      const asset = env.svc.readReleaseAsset({ releaseId: release.id });
      expect(asset.isEntryHtml).toBe(true);
      expect(asset.content.toString('utf8')).toContain('<script src="/_rakko/bridge.js"></script>');

      const embeddedNone = env.svc.buildSandboxCsp({
        surface: 'sidebar',
        approvedCapabilities: BASE_MANIFEST.capabilities,
        mainWorkbenchOrigin: 'http://127.0.0.1:3741',
        appBridgeOrigin: 'http://127.0.0.1:3741',
      });
      expect(embeddedNone).toContain("connect-src 'none'");
      expect(embeddedNone).toContain('frame-ancestors http://127.0.0.1:3741');

      const standaloneWithDomain = env.svc.buildSandboxCsp({
        surface: 'standalone-url',
        approvedCapabilities: { ...BASE_MANIFEST.capabilities, networkDomains: ['api.github.com'] },
        mainWorkbenchOrigin: 'http://127.0.0.1:3741',
        appBridgeOrigin: 'http://127.0.0.1:3741',
      });
      expect(standaloneWithDomain).toContain('connect-src http://127.0.0.1:3741 https://api.github.com');
      expect(standaloneWithDomain).toContain("frame-ancestors 'none'");
    } finally {
      await env.cleanup();
    }
  });

  it('APP-06 / APP-07 / APP-08: enforces isolated KV/Records/Files quotas, append-only share, capability gates, and suspend revocation', async () => {
    const env = makeTempEnv();
    try {
      const ctxA = makeCtx({ actorUserId: 'usr_01USER_A_000000000000000' });
      const ctxB = makeCtx({ actorUserId: 'usr_01USER_B_000000000000000' });
      const { app, release } = await env.svc.packRelease(ctxA, {
        manifest: BASE_MANIFEST,
        files: { 'index.html': BASE_HTML },
        channel: 'stable',
      });
      await env.svc.installApp(ctxA, { appId: app.id });
      await env.svc.installApp(ctxB, { appId: app.id });

      // KV per-user isolation + maxMb quota (~1KB limit in BASE_MANIFEST)
      await env.svc.kvOp(ctxA, { op: 'set', appId: app.id, key: 'theme', value: 'warm' });
      expect(await env.svc.kvOp(ctxA, { op: 'get', appId: app.id, key: 'theme' })).toBe('warm');
      expect(await env.svc.kvOp(ctxB, { op: 'get', appId: app.id, key: 'theme' })).toBeNull();
      await expect(
        env.svc.kvOp(ctxA, { op: 'set', appId: app.id, key: 'big', value: 'X'.repeat(4000) }),
      ).rejects.toMatchObject({ code: 'BUDGET_CAP_EXCEEDED' });

      // Records: workspace member can create & query; external share visitor in append-only can create but CANNOT query
      await env.svc.recordsOp(ctxA, {
        op: 'create',
        appId: app.id,
        collection: 'invoices',
        data: { vendor: 'Acme', status: 'pending' },
      });
      const rows = (await env.svc.recordsOp(ctxA, {
        op: 'query',
        appId: app.id,
        collection: 'invoices',
        where: { status: 'pending' },
      })) as Array<{ data: { vendor: string } }>;
      expect(rows).toHaveLength(1);

      await env.svc.recordsOp(ctxA, {
        op: 'create',
        appId: app.id,
        collection: 'invoices',
        data: { vendor: 'VisitorSubmit' },
        shareVisitorRef: 'vis_1',
      });
      await expect(
        env.svc.recordsOp(ctxA, {
          op: 'query',
          appId: app.id,
          collection: 'invoices',
          shareVisitorRef: 'vis_1',
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      // Files quota enforcement
      const uploaded = (await env.svc.filesOp(ctxA, {
        op: 'upload',
        appId: app.id,
        filename: 'note.txt',
        mimeType: 'text/plain',
        contentBase64: Buffer.from('hello').toString('base64'),
      })) as { id: string };
      expect(uploaded.id).toBeTruthy();
      await expect(
        env.svc.filesOp(ctxA, {
          op: 'upload',
          appId: app.id,
          filename: 'too-big.bin',
          mimeType: 'application/octet-stream',
          contentBase64: Buffer.alloc(3000).toString('base64'),
        }),
      ).rejects.toMatchObject({ code: 'BUDGET_CAP_EXCEEDED' });

      // APP-07 & APP-08: capability gates + immediate revocation on suspendApp
      const { token, payload } = env.svc.issueCapabilityToken({
        appId: app.id,
        releaseId: release.id,
        orgId: ctxA.orgId,
        workspaceId: ctxA.workspaceId,
        userId: ctxA.actorUserId,
        surface: 'sidebar',
        approvedCapabilities: BASE_MANIFEST.capabilities,
      });
      expect(env.svc.verifyCapabilityToken(token).appId).toBe(app.id);
      expect(() => env.svc.assertAiTierAllowed(payload, 'fast')).not.toThrow();
      expect(() => env.svc.assertAiTierAllowed(payload, 'reasoning')).toThrow(/FORBIDDEN|not in approved/);
      expect(() => env.svc.assertWorkflowAllowed(payload, 'unapproved-wf')).toThrow(/not in approved/);
      expect(() => env.svc.assertMcpToolAllowed(payload, 'shell.exec')).toThrow(/not in approved/);
      expect(() => env.svc.assertKbAllowed(payload, 'dedicated')).not.toThrow();
      expect(() => env.svc.assertKbAllowed(payload, 'finance-policy')).not.toThrow();
      expect(() => env.svc.assertKbAllowed(payload, 'hr-secrets')).toThrow(/not in approved/);

      const suspended = await env.svc.suspendApp(ctxA, { appId: app.id, reason: 'emergency' });
      expect(suspended.revokedTokens).toBeGreaterThanOrEqual(1);
      expect(() => env.svc.verifyCapabilityToken(token)).toThrow(/revoked|suspended/i);
    } finally {
      await env.cleanup();
    }
  });

  it('APP-09 / APP-10: enforces share link passcode brute-force limit, workspace_members auth, expiry, and micro-USD quota', async () => {
    const env = makeTempEnv();
    try {
      const ctx = makeCtx();
      const { app } = await env.svc.packRelease(ctx, {
        manifest: BASE_MANIFEST,
        files: { 'index.html': BASE_HTML },
        channel: 'stable',
      });

      // Passcode share link
      const passShare = await env.svc.createShareLink(ctx, {
        appId: app.id,
        targetKind: 'channel',
        targetValue: 'stable',
        accessPolicy: 'passcode',
        passcode: 'secret2026',
        quotaMicros: 500,
        rateLimitRpm: 2,
        allowVisitorByok: true,
      });

      // Wrong passcode x5 -> 6th hits RATE_LIMITED brute-force lock
      for (let i = 0; i < 5; i++) {
        await expect(
          env.svc.verifyShareAccess({ shareToken: passShare.shareToken, passcode: 'wrong', visitorIp: '10.0.0.9' }),
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      }
      await expect(
        env.svc.verifyShareAccess({ shareToken: passShare.shareToken, passcode: 'secret2026', visitorIp: '10.0.0.9' }),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED' });

      // Valid passcode from clean IP succeeds
      const ok = await env.svc.verifyShareAccess({
        shareToken: passShare.shareToken,
        passcode: 'secret2026',
        visitorIp: '10.0.0.10',
      });
      expect(ok.payload.allowVisitorByok).toBe(true);

      // APP-09: Quota & RPM enforcement
      env.svc.chargeShareAiSpend(passShare.shareLink.id, 400);
      expect(() => env.svc.chargeShareAiSpend(passShare.shareLink.id, 200)).toThrow(/quota exceeded/i);
      env.svc.checkShareRateLimit(passShare.shareLink.id, '10.0.0.10', 2);
      env.svc.checkShareRateLimit(passShare.shareLink.id, '10.0.0.10', 2);
      expect(() => env.svc.checkShareRateLimit(passShare.shareLink.id, '10.0.0.10', 2)).toThrow(/rate limit/i);

      // workspace_members link rejects unauthenticated
      const wsShare = await env.svc.createShareLink(ctx, {
        appId: app.id,
        targetKind: 'version',
        targetValue: '1.0.0',
        accessPolicy: 'workspace_members',
      });
      await expect(env.svc.verifyShareAccess({ shareToken: wsShare.shareToken })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      const wsOk = await env.svc.verifyShareAccess({
        shareToken: wsShare.shareToken,
        authenticatedWorkspaceId: ctx.workspaceId,
        authenticatedUserId: ctx.actorUserId,
      });
      expect(wsOk.release.version).toBe('1.0.0');

      // Expired link rejected
      const expiredShare = await env.svc.createShareLink(ctx, {
        appId: app.id,
        targetKind: 'channel',
        targetValue: 'stable',
        accessPolicy: 'public',
        expiresAtMs: Date.now() - 1000,
      });
      await expect(env.svc.verifyShareAccess({ shareToken: expiredShare.shareToken })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    } finally {
      await env.cleanup();
    }
  });

  it('SVC-05: boots independently via server.ts, passes /healthz, and serves HttpRpcTransport calls', async () => {
    const handle = await startAppHostingServer({ internalSecret: 'sec_app_test' });
    try {
      const health = await fetch(`${handle.baseUrl}/healthz`).then((r) => r.json());
      expect(health).toEqual({ ok: true, service: 'app-hosting' });

      const rpc = new HttpRpcTransport({
        baseUrls: { 'app-hosting': handle.baseUrl },
        internalSecret: 'sec_app_test',
      });
      const apps = await rpc.invoke<unknown[]>('app-hosting', 'listApps', makeCtx(), {});
      expect(apps).toEqual([]);
    } finally {
      await handle.close();
    }
  });

  it('APP-11: encrypts GitHub/GitLab tokens, provisions repos, auto-pushes debounced edits to draft, and tags stable releases on real Git remote', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-app-space-git-'));
    const bareRemote = path.join(tmpDir, 'remote-invoice.git');
    fs.mkdirSync(bareRemote, { recursive: true });
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRemote, stdio: 'ignore' });

    const createdRequests: Array<{ url: string; method: string; body?: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      createdRequests.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });

      // GitHub mock
      if (url === 'https://api.github.com/user') {
        return new Response(JSON.stringify({ login: 'octodev' }), { status: 200 });
      }
      if (url === 'https://api.github.com/orgs/acme-org') {
        return new Response(JSON.stringify({ login: 'acme-org' }), { status: 200 });
      }
      if (url === 'https://api.github.com/orgs/acme-org/repos' && method === 'POST') {
        return new Response(
          JSON.stringify({
            full_name: 'acme-org/gh-demo',
            html_url: 'https://github.com/acme-org/gh-demo',
            clone_url: bareRemote,
            default_branch: 'main',
          }),
          { status: 201 },
        );
      }

      // Self-hosted GitLab mock
      if (url === 'https://gitlab.internal/api/v4/user') {
        return new Response(JSON.stringify({ username: 'gluser' }), { status: 200 });
      }
      if (url === 'https://gitlab.internal/api/v4/groups/platform-team') {
        return new Response(JSON.stringify({ id: 42, full_path: 'platform-team' }), { status: 200 });
      }
      if (url === 'https://gitlab.internal/api/v4/projects' && method === 'POST') {
        return new Response(
          JSON.stringify({
            path_with_namespace: 'platform-team/gl-demo',
            web_url: 'https://gitlab.internal/platform-team/gl-demo',
            http_url_to_repo: bareRemote,
            default_branch: 'main',
          }),
          { status: 201 },
        );
      }

      return new Response('not found', { status: 404 });
    };

    const dbPath = path.join(tmpDir, 'app-hosting.sqlite');
    const repo = new AppHostingRepository(dbPath);
    const svc = createAppHostingService({
      repository: repo,
      artifactsRoot: path.join(tmpDir, 'artifacts'),
      appDataRoot: path.join(tmpDir, 'app-data'),
      spacesRoot: path.join(tmpDir, 'spaces'),
      tokenSecret: 'app-11-secret-key-for-encryption',
      fetchImpl: mockFetch,
      autoSyncDebounceMs: 120,
    });

    try {
      const ctx = makeCtx();
      const space = await svc.ensureDefaultSpace(ctx);
      expect(space.slug).toBe('personal');

      // 1. Save GitHub + self-hosted GitLab providers with PATs and verify ZERO plaintext in SQLite
      const ghPat = 'ghp_super_secret_token_never_plaintext_123';
      const glPat = 'glpat_enterprise_secret_never_plaintext_456';
      const ghProv = await svc.saveGitProvider(ctx, {
        kind: 'github',
        name: 'Acme GitHub',
        defaultNamespace: 'acme-org',
        defaultVisibility: 'private',
        token: ghPat,
      });
      const glProv = await svc.saveGitProvider(ctx, {
        kind: 'gitlab',
        name: 'Internal GitLab',
        baseUrl: 'https://gitlab.internal',
        defaultNamespace: 'platform-team',
        defaultVisibility: 'internal',
        token: glPat,
      });
      expect(ghProv.hasToken).toBe(true);
      expect(glProv.hasToken).toBe(true);
      expect(glProv.apiBaseUrl).toBe('https://gitlab.internal/api/v4');

      const rawDbBytes = fs.readFileSync(dbPath).toString('utf8');
      expect(rawDbBytes).not.toContain(ghPat);
      expect(rawDbBytes).not.toContain(glPat);

      // 2. Test connections for both GitHub Org & Self-hosted GitLab Group
      const ghTest = await svc.testGitProvider(ctx, { providerId: ghProv.id });
      expect(ghTest.ok).toBe(true);
      expect(ghTest.namespaceResolved).toBe('acme-org');

      const glTest = await svc.testGitProvider(ctx, { providerId: glProv.id });
      expect(glTest.ok).toBe(true);
      expect(glTest.namespaceResolved).toBe('platform-team');

      // 3. Provision Space app via self-hosted GitLab API (backed by real local bare Git remote)
      await svc.saveSpace(ctx, {
        id: space.id,
        slug: space.slug,
        name: 'Engineering Space',
        gitProviderId: glProv.id,
        gitNamespace: 'platform-team',
        defaultRepoVisibility: 'internal',
        autoSyncDefault: true,
      });

      const created = await svc.createSpaceApp(ctx, {
        spaceId: space.id,
        slug: 'gl-demo',
        name: 'GitLab Demo AI App',
        templateKind: 'ai-app',
        autoSync: true,
      });
      expect(created.binding.repoFullName).toBe('platform-team/gl-demo');
      expect(created.binding.syncStatus).toBe('synced');
      expect(created.binding.lastCommitSha).toBeTruthy();
      expect(createdRequests.some((r) => r.url === 'https://gitlab.internal/api/v4/projects' && r.method === 'POST')).toBe(
        true,
      );

      // Verify bare remote received initial commit on `draft` branch and .git/config has NO PAT
      const initialRemoteSha = execFileSync('git', ['rev-parse', 'refs/heads/draft'], {
        cwd: bareRemote,
        encoding: 'utf8',
      }).trim();
      expect(initialRemoteSha).toBe(created.binding.lastCommitSha);
      const gitConfigText = fs.readFileSync(path.join(created.binding.localDir, '.git', 'config'), 'utf8');
      expect(gitConfigText).not.toContain(glPat);

      // 4. Modify file on disk -> debounced real-time auto-sync commits & pushes new SHA to `draft`
      const indexHtmlPath = path.join(created.binding.localDir, 'index.html');
      fs.writeFileSync(indexHtmlPath, `${fs.readFileSync(indexHtmlPath, 'utf8')}\n<!-- live edit -->\n`, 'utf8');

      const deadline = Date.now() + 5000;
      let latestRemoteSha = initialRemoteSha;
      while (latestRemoteSha === initialRemoteSha && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 80));
        latestRemoteSha = execFileSync('git', ['rev-parse', 'refs/heads/draft'], {
          cwd: bareRemote,
          encoding: 'utf8',
        }).trim();
      }
      expect(latestRemoteSha).not.toBe(initialRemoteSha);

      const updatedBinding = (await svc.listGitBindings(ctx)).find((b) => b.appId === created.app.id);
      expect(updatedBinding?.lastCommitSha).toBe(latestRemoteSha);
      expect(updatedBinding?.syncStatus).toBe('synced');

      // 5. Promote to stable -> merges to main and pushes immutable v1.0.0 tag to bare remote!
      await svc.promoteChannel(ctx, { appId: created.app.id, version: '1.0.0', channel: 'stable' });
      const remoteMainSha = execFileSync('git', ['rev-parse', 'refs/heads/main'], {
        cwd: bareRemote,
        encoding: 'utf8',
      }).trim();
      const remoteTagSha = execFileSync('git', ['rev-list', '-n', '1', 'refs/tags/v1.0.0'], {
        cwd: bareRemote,
        encoding: 'utf8',
      }).trim();
      expect(remoteMainSha).toBe(latestRemoteSha);
      expect(remoteTagSha).toBe(latestRemoteSha);

      const rels = await svc.listReleases(ctx, { appId: created.app.id });
      expect(rels[0]?.gitCommitSha).toBe(latestRemoteSha);
    } finally {
      await svc.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
