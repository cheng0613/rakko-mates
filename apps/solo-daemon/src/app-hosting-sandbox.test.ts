import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRakkoAppSdk } from '@rakko/app-sdk';
import { buildPiBridgeExtensionSource } from '@rakko/service-session-runtime';
import { createSoloDaemon } from './daemon.js';

describe('Solo Daemon Isolated App Sandbox & Capability Bridge (APP-05 / APP-08 / APP-09 / APP-10)', () => {
  it('serves micro-apps on isolated origin, injects /_rakko/bridge.js, enforces CSP/passcode/quota/BYOK, and revokes on suspend', async () => {
    // Mock upstream LLM endpoint that validates visitor BYOK key when supplied
    let receivedByokAuth = '';
    const upstream = http.createServer((req, res) => {
      receivedByokAuth = req.headers.authorization ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-fast',
          choices: [{ message: { content: 'BYOK_OK_RESPONSE' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const upstreamBaseUrl = `http://127.0.0.1:${upstreamPort}`;

    const daemon = await createSoloDaemon({
      port: 0,
      sandboxPort: 0,
      modelRoutes: {
        fast: [
          {
            providerId: 'mock',
            protocol: 'openai-chat',
            baseUrl: upstreamBaseUrl,
            modelId: 'mock-fast',
            inputMicrosPer1k: 1000,
            outputMicrosPer1k: 1000,
          },
        ],
        standard: [],
        expert: [],
        'vision-cua': [],
      },
      upstreamExecutor: async (route) => ({
        status: 200,
        response: {
          id: 'resp_mock_1',
          model: route.modelId,
          text: 'HOST_AI_RESPONSE',
          toolCalls: [],
          stopReason: 'stop',
          usage: { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      }),
    });

    try {
      // 1. Isolated origin check
      expect(daemon.sandboxOrigin).not.toBe(daemon.baseUrl);
      expect(daemon.sandboxPort).not.toBe(daemon.port);

      // 2. /_rakko/bridge.js auto-injected script is served from sandbox origin
      const bridgeRes = await fetch(`${daemon.sandboxOrigin}/_rakko/bridge.js`);
      expect(bridgeRes.status).toBe(200);
      const bridgeText = await bridgeRes.text();
      expect(bridgeText).toContain('window.rakko = api');

      // 3. Install built-in demo micro-app via InProcess RPC
      const ctx = daemon.db.createRequestContext('trc_sandbox_test');
      const demo = (await daemon.transport.invoke('app-hosting', 'installDemoApp', ctx, {})) as {
        app: { id: string };
        release: { id: string; version: string };
      };

      // 4. Embedded asset response injects /_rakko/bridge.js & enforces connect-src 'none' (APP-05)
      const embeddedRes = await fetch(`${daemon.sandboxOrigin}/app/${demo.release.id}/?surface=sidebar`);
      expect(embeddedRes.status).toBe(200);
      const csp = embeddedRes.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("connect-src 'none'");
      expect(csp).toContain(`frame-ancestors ${daemon.baseUrl}`);
      const embeddedHtml = await embeddedRes.text();
      expect(embeddedHtml).toContain('<script src="/_rakko/bridge.js"></script>');

      // 5. Embedded bridgeInvoke works for KV & AI
      await daemon.transport.invoke('app-hosting', 'bridgeInvoke', ctx, {
        appId: demo.app.id,
        releaseId: demo.release.id,
        surface: 'sidebar',
        method: 'kv',
        payload: { op: 'set', key: 'k1', value: { hello: 'world' } },
      });
      const kvVal = await daemon.transport.invoke('app-hosting', 'bridgeInvoke', ctx, {
        appId: demo.app.id,
        releaseId: demo.release.id,
        surface: 'sidebar',
        method: 'kv',
        payload: { op: 'get', key: 'k1' },
      });
      expect(kvVal).toEqual({ hello: 'world' });

      // 6. Create passcode-protected share link with tight AI quota (150 micros) + visitor BYOK allowed
      const createdShare = await daemon.appHosting.createShareLink(ctx, {
        appId: demo.app.id,
        targetKind: 'channel',
        targetValue: 'stable',
        accessPolicy: 'passcode',
        passcode: 'open-sesame',
        quotaMicros: 150,
        rateLimitRpm: 30,
        allowVisitorByok: true,
      });

      // Unauthenticated GET returns passcode form
      const lockedRes = await fetch(`${daemon.sandboxOrigin}/s/${createdShare.shareToken}/`);
      expect(lockedRes.status).toBe(200);
      expect(await lockedRes.text()).toContain('受口令保护的托管应用');

      // Unlock with passcode -> standalone HTML carries <meta name="rakko-share-ctx"> + standalone CSP
      const unlockedRes = await fetch(
        `${daemon.sandboxOrigin}/s/${createdShare.shareToken}/?passcode=open-sesame`,
      );
      expect(unlockedRes.status).toBe(200);
      const standaloneCsp = unlockedRes.headers.get('content-security-policy') ?? '';
      expect(standaloneCsp).toContain(`connect-src ${daemon.baseUrl}`);
      expect(standaloneCsp).toContain("frame-ancestors 'none'");
      const unlockedHtml = await unlockedRes.text();
      const metaMatch = unlockedHtml.match(/name="rakko-share-ctx" content="([^"]+)"/);
      expect(metaMatch).toBeTruthy();
      const shareCtxJson = JSON.parse(
        metaMatch![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>'),
      ) as { bridgeOrigin: string; capabilityToken: string };

      const sdk = createRakkoAppSdk({
        bridgeOrigin: shareCtxJson.bridgeOrigin,
        capabilityToken: shareCtxJson.capabilityToken,
      });

      // External share append-only: create succeeds, query blocked with FORBIDDEN
      const rec = await sdk.records.create('notes', { text: 'from visitor' });
      expect(rec.id).toBeTruthy();
      await expect(sdk.records.query('notes')).rejects.toThrow(/append-only/i);

      // Unapproved tier blocked with FORBIDDEN (APP-08)
      await expect(
        sdk.ai.complete({ tier: 'expert', messages: [{ role: 'user', content: 'hi' }] }),
      ).rejects.toThrow(/not in approved/i);

      // First AI call spends 200 micros (> 150 micros cap) -> triggers SHARE_QUOTA_EXCEEDED on charge or next call
      await expect(
        sdk.ai.complete({ tier: 'fast', messages: [{ role: 'user', content: 'hi' }] }),
      ).rejects.toThrow(/quota exceeded/i);

      // Static share page STILL opens cleanly even after quota exhausted (APP-09)
      const stillAlive = await fetch(`${daemon.sandboxOrigin}/s/${createdShare.shareToken}/?passcode=open-sesame`);
      expect(stillAlive.status).toBe(200);

      // Visitor BYOK key succeeds in-memory and leaves zero trace in DB (APP-09)
      const byokSecret = 'sk-visitor-temp-ephemeral-9999';
      const byokRes = await sdk.ai.complete({
        tier: 'fast',
        messages: [{ role: 'user', content: 'summarize' }],
        visitorByokKey: byokSecret,
      });
      expect(byokRes.text).toBe('BYOK_OK_RESPONSE');
      expect(byokRes.usedVisitorByok).toBe(true);
      expect(receivedByokAuth).toBe(`Bearer ${byokSecret}`);

      // A2-04: Live SSE streaming over /api/app-bridge/v1/ai/stream (with in-memory BYOK)
      const streamChunks: string[] = [];
      const streamRes = await sdk.ai.stream(
        {
          tier: 'fast',
          messages: [{ role: 'user', content: 'stream me' }],
          visitorByokKey: byokSecret,
        },
        (chunk) => {
          if (chunk.kind === 'text_delta' && chunk.text) streamChunks.push(chunk.text);
        },
      );
      expect(streamChunks.join('')).toBe('BYOK_OK_RESPONSE');
      expect(streamRes.usedVisitorByok).toBe(true);

      // Verify zero DB persistence of visitor BYOK key
      const shareRows = daemon.db.db.prepare('SELECT * FROM app_share_links').all();
      expect(JSON.stringify(shareRows)).not.toContain(byokSecret);

      // Suspend app -> capability token immediately rejected on /api/app-bridge/v1/* (APP-08)
      await daemon.appHosting.suspendApp(ctx, { appId: demo.app.id, reason: 'security test' });
      await expect(sdk.records.create('notes', { text: 'after suspend' })).rejects.toThrow(/revoked|suspended/i);

      // APP-04: Verify Agent-side rakko_app_forge HTTP bridge & Pi extension tool registration
      const piBridgeCode = buildPiBridgeExtensionSource('test-model');
      expect(piBridgeCode).toContain('app_validate_manifest');
      expect(piBridgeCode).toContain('app_pack_draft');

      const forgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rakko-forge-app-'));
      try {
        fs.writeFileSync(
          path.join(forgeDir, 'rakko.app.json'),
          JSON.stringify({
            manifestVersion: 1,
            slug: 'forged-mini',
            name: 'Forged Mini',
            version: '1.0.0',
            entry: 'index.html',
            surfaces: ['sidebar'],
          }),
          'utf8',
        );
        fs.writeFileSync(path.join(forgeDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');

        const { sessionToken } = await daemon.modelGateway.issueSessionToken(ctx, {
          sessionId: 'ses_forge_test',
          allowedGroups: ['fast'],
        });

        const valRes = await fetch(`${daemon.baseUrl}/api/forge/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
          body: JSON.stringify({ sourceDir: forgeDir }),
        });
        expect(valRes.status).toBe(200);
        const valJson = (await valRes.json()) as { ok: boolean; result: { valid: boolean } };
        expect(valJson.ok).toBe(true);
        expect(valJson.result.valid).toBe(true);

        // Agent attempting to push to stable is hard-blocked with 403 FORBIDDEN (APP-04)
        const stableDeny = await fetch(`${daemon.baseUrl}/api/forge/pack-draft`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
          body: JSON.stringify({ sourceDir: forgeDir, targetChannel: 'stable' }),
        });
        expect(stableDeny.status).toBe(403);

        // Agent packing to draft succeeds & returns isolated sandbox preview URL
        const draftOk = await fetch(`${daemon.baseUrl}/api/forge/pack-draft`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
          body: JSON.stringify({ sourceDir: forgeDir, targetChannel: 'draft' }),
        });
        expect(draftOk.status).toBe(200);
        const draftJson = (await draftOk.json()) as { ok: boolean; result: { previewUrl: string } };
        expect(draftJson.result.previewUrl).toContain(daemon.sandboxOrigin);

        // A2-02: Verify /api/runtime/question authenticates via sessionToken and persists async question
        const qRes = await fetch(`${daemon.baseUrl}/api/runtime/question`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-rakko-session-token': sessionToken },
          body: JSON.stringify({ prompt: 'Deploy draft?', options: ['Yes', 'No'] }),
        });
        expect(qRes.status).toBe(200);
        const qJson = (await qRes.json()) as { ok: boolean; result: { id: string; sessionId: string; options: string[] } };
        expect(qJson.ok).toBe(true);
        expect(qJson.result.sessionId).toBe('ses_forge_test');
        expect(qJson.result.options).toEqual(['Yes', 'No']);
        const pendingQs = await daemon.sessionRuntime.listPendingQuestions(ctx, { sessionId: 'ses_forge_test' });
        expect(pendingQs.some((q) => q.id === qJson.result.id)).toBe(true);

        // A2-04: Verify /_rakko/bridge.js includes ai.stream + in-memory BYOK modal
        const bridgeRes = await fetch(`${daemon.sandboxOrigin}/_rakko/bridge.js`);
        const bridgeBody = await bridgeRes.text();
        expect(bridgeBody).toContain('openByokDialog');
        expect(bridgeBody).toContain('/api/app-bridge/v1/ai/stream');
      } finally {
        fs.rmSync(forgeDir, { recursive: true, force: true });
      }
    } finally {
      await daemon.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
