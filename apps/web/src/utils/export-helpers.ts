import type {
  ProjectAssetRecord,
  TeammateRecord,
  WikiPageRecord,
  WorkflowRecord,
} from '@rakko/contracts';
import type { RakkoWsClient, StreamEventMessage } from '@rakko/ui-host-sdk';
import type { SessionSummary } from '@rakko/ui-session';
import type { ProjectSummary } from '../app-types.js';

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(href);
}

export async function exportSessionMarkdown(opts: {
  client: RakkoWsClient;
  session: SessionSummary;
  taskExportDir?: string;
  showToast: (msg: string) => void;
}): Promise<void> {
  const { client, session: s, taskExportDir, showToast } = opts;
  try {
    const evs = await client.rpc<StreamEventMessage[]>('session-runtime.listEvents', {
      sessionId: s.id,
      afterSeq: 0,
      limit: 2000,
    });
    const lines: string[] = [
      `# ${s.title}`,
      '',
      `- Session ID: \`${s.id}\``,
      `- Harness: \`${s.harness}\` · Model Group: \`${s.modelGroup}\``,
      `- Working Dir: \`${s.workingDir}\``,
      `- Exported At: ${new Date().toISOString()}`,
      '',
      '---',
      '',
    ];
    for (const ev of evs) {
      const d = (ev.data ?? {}) as Record<string, unknown>;
      if (ev.topic === 'session.event.appended') {
        if (d.role === 'user' && typeof d.prompt === 'string') {
          lines.push(`## 用户`, '', d.prompt, '');
        } else if (d.role === 'assistant' && typeof d.text === 'string') {
          lines.push(`## 助手 (${String(d.harness ?? s.harness)})`, '', d.text, '');
        } else if (d.role === 'system' && typeof d.error === 'string') {
          lines.push(`> 系统错误：${d.error}`, '');
        }
      } else if (ev.topic === 'tool.call.started') {
        lines.push(`- Tool \`${String(d.toolName ?? 'tool')}\``);
      }
    }
    const safeName = s.title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 48) || s.id;
    const markdownBody = lines.join('\n');
    if (taskExportDir) {
      const savedRes = await client
        .rpc<{ saved: boolean; filePath?: string }>('workspace-node.exportTaskMarkdown', {
          filename: `${safeName}.md`,
          content: markdownBody,
        })
        .catch(() => null);
      if (savedRes?.saved && savedRes.filePath) {
        showToast(`已导出 Markdown 至 ${savedRes.filePath}`);
        return;
      }
    }
    downloadTextFile(`${safeName}.md`, markdownBody, 'text/markdown;charset=utf-8');
    showToast(`已导出 Markdown：${safeName}.md`);
  } catch (err) {
    showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function exportProjectBundle(opts: {
  client: RakkoWsClient;
  project: ProjectSummary;
  showToast: (msg: string) => void;
}): Promise<void> {
  const { client, project, showToast } = opts;
  try {
    const [wfs, projTms, wikiPages, assets] = await Promise.all([
      client
        .rpc<WorkflowRecord[]>('workflow-orchestrator.listWorkflows', { projectId: project.id })
        .catch(() => []),
      client
        .rpc<Array<{ teammate: TeammateRecord }>>('identity-team.listProjectTeammates', { projectId: project.id })
        .catch(() => []),
      client.rpc<WikiPageRecord[]>('knowledge-memory.wikiList', { projectId: project.id }).catch(() => []),
      client
        .rpc<ProjectAssetRecord[]>('knowledge-memory.assetList', { projectId: project.id, limit: 200 })
        .catch(() => []),
    ]);
    const bundle = {
      format: 'rakko.project-bundle/v1',
      exportedAt: new Date().toISOString(),
      project: {
        name: project.name,
        sourceKind: project.sourceKind,
        repoUrl: project.repoUrl,
        defaultBranch: project.defaultBranch,
        defaultDriver: project.defaultDriver,
        preferredMode: project.preferredMode,
        deploymentTarget: project.deploymentTarget ?? 'local',
      },
      teammates: projTms.map(({ teammate }) => ({
        slug: teammate.slug,
        displayName: teammate.displayName,
        kind: teammate.kind,
        roleCategory: teammate.roleCategory,
        personaPrompt: teammate.personaPrompt,
        defaultHarness: teammate.defaultHarness,
        modelPolicy: teammate.modelPolicy,
        permissionMode: teammate.permissionMode,
        worktreeMode: teammate.worktreeMode,
        boundSkills: teammate.boundSkills,
        wikiWritePaths: teammate.wikiWritePaths,
        humanProfile: teammate.humanProfile,
      })),
      workflows: wfs.map((w) => ({
        slug: w.slug,
        name: w.name,
        version: w.version,
        status: w.status,
        verified: Boolean(w.lastVerifiedRunId),
        definition: w.definition,
      })),
      wiki: wikiPages.map((p) => ({
        path: p.path,
        title: p.title,
        summary: p.summary,
        content: p.content,
        links: p.links,
        sourceAssetUris: p.sourceAssetUris,
      })),
      rawAssets: assets.map((a) => ({
        id: a.id,
        uri: a.uri,
        name: a.name,
        kind: a.kind,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        sha256: a.sha256,
      })),
    };
    const filename = `${project.name.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5-]+/g, '-')}-rakko-bundle.json`;
    downloadTextFile(filename, `${JSON.stringify(bundle, null, 2)}\n`, 'application/json');
    showToast(`已导出「${project.name}」可移植项目包（含伙伴/流程/Wiki，支持后续一键上云）`);
  } catch (err) {
    showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
  }
}
