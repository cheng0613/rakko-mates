import { useCallback, useEffect, useState } from 'react';
import type {
  McpServerRecord,
  McpToolFingerprintRecord,
  McpToolRosterEntry,
  MemoryCategory,
  MemoryEntryRecord,
  MemoryScope,
  MemorySearchHit,
  PromptMemoryIndex,
  SkillDocument,
  SkillListResult,
} from '@rakko/contracts';

export interface EcosystemPanelProps {
  connected: boolean;
  workingDir: string;
  invokeKmRpc: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onStatusNotice?: (msg: string) => void;
}

type SubTab = 'memory' | 'skills' | 'mcp';

export function EcosystemPanel({ connected, workingDir, invokeKmRpc, onStatusNotice }: EcosystemPanelProps) {
  const [subTab, setSubTab] = useState<SubTab>('memory');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Memory state
  const [memIndex, setMemIndex] = useState<PromptMemoryIndex | null>(null);
  const [memories, setMemories] = useState<MemoryEntryRecord[]>([]);
  const [memQuery, setMemQuery] = useState('');
  const [memHits, setMemHits] = useState<MemorySearchHit[] | null>(null);
  const [memScope, setMemScope] = useState<MemoryScope>('project');
  const [memCategory, setMemCategory] = useState<MemoryCategory>('project');
  const [memName, setMemName] = useState('');
  const [memTitle, setMemTitle] = useState('');
  const [memDesc, setMemDesc] = useState('');
  const [memBody, setMemBody] = useState('');
  const [showAddMem, setShowAddMem] = useState(false);

  // Skills state
  const [skillList, setSkillList] = useState<SkillListResult | null>(null);
  const [selectedSkill, setSelectedSkill] = useState<SkillDocument | null>(null);
  const [showAddSkill, setShowAddSkill] = useState(false);
  const [skillSlug, setSkillSlug] = useState('');
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillContent, setSkillContent] = useState('');

  // External MCP state
  const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);
  const [mcpTools, setMcpTools] = useState<McpToolRosterEntry[]>([]);
  const [inspectedTool, setInspectedTool] = useState<McpToolFingerprintRecord | null>(null);
  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpSlug, setMcpSlug] = useState('');
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'streamable-http'>('streamable-http');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpSecretHeaderKey, setMcpSecretHeaderKey] = useState('');
  const [mcpSecretHeaderVal, setMcpSecretHeaderVal] = useState('');

  const refreshMemory = useCallback(async () => {
    if (!connected) return;
    const [idx, list] = await Promise.all([
      invokeKmRpc<PromptMemoryIndex>('getPromptMemoryIndex', { workingDir }),
      invokeKmRpc<MemoryEntryRecord[]>('memoryList', { workingDir }),
    ]);
    setMemIndex(idx);
    setMemories(list);
  }, [connected, invokeKmRpc, workingDir]);

  const refreshSkills = useCallback(async () => {
    if (!connected) return;
    const res = await invokeKmRpc<SkillListResult>('listSkills', { workingDir });
    setSkillList(res);
  }, [connected, invokeKmRpc, workingDir]);

  const refreshMcp = useCallback(async () => {
    if (!connected) return;
    const [servers, tools] = await Promise.all([
      invokeKmRpc<McpServerRecord[]>('mcpListServers'),
      invokeKmRpc<McpToolRosterEntry[]>('mcpListTools', { includeDrifted: true }),
    ]);
    setMcpServers(servers);
    setMcpTools(tools);
  }, [connected, invokeKmRpc]);

  useEffect(() => {
    if (!connected) return;
    setError('');
    if (subTab === 'memory') void refreshMemory().catch((e) => setError(e instanceof Error ? e.message : String(e)));
    if (subTab === 'skills') void refreshSkills().catch((e) => setError(e instanceof Error ? e.message : String(e)));
    if (subTab === 'mcp') void refreshMcp().catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [connected, subTab, workingDir, refreshMemory, refreshSkills, refreshMcp]);

  const handleSearchMemory = async () => {
    if (!memQuery.trim()) {
      setMemHits(null);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const hits = await invokeKmRpc<MemorySearchHit[]>('memorySearch', {
        query: memQuery.trim(),
        workingDir,
        limit: 12,
      });
      setMemHits(hits);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveMemory = async () => {
    if (!memName.trim() || !memTitle.trim() || !memDesc.trim()) return;
    setBusy(true);
    setError('');
    try {
      const res = await invokeKmRpc<{ warning?: string }>('memoryWrite', {
        scope: memScope,
        category: memCategory,
        name: memName.trim(),
        title: memTitle.trim(),
        description: memDesc.trim(),
        body: memBody.trim() || memDesc.trim(),
        mode: 'upsert',
        workingDir,
      });
      setMemName('');
      setMemTitle('');
      setMemDesc('');
      setMemBody('');
      setShowAddMem(false);
      await refreshMemory();
      onStatusNotice?.(res.warning ? `记忆已保存（提示：${res.warning}）` : '记忆已保存');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteMemory = async (entry: MemoryEntryRecord) => {
    setBusy(true);
    setError('');
    try {
      await invokeKmRpc('memoryDelete', { scope: entry.scope, name: entry.name, workingDir });
      await refreshMemory();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleProjectTrust = async (trusted: boolean) => {
    setBusy(true);
    setError('');
    try {
      await invokeKmRpc('setProjectTrust', { workingDir, trusted });
      await refreshSkills();
      onStatusNotice?.(trusted ? '已信任当前仓库的 .rakko/skills/' : '已撤销当前仓库的技能信任');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSkill = async () => {
    if (!skillSlug.trim() || !skillDesc.trim() || !skillContent.trim()) return;
    setBusy(true);
    setError('');
    try {
      await invokeKmRpc('saveWorkspaceSkill', {
        slug: skillSlug.trim(),
        name: skillName.trim() || skillSlug.trim(),
        description: skillDesc.trim(),
        content: skillContent,
      });
      setSkillSlug('');
      setSkillName('');
      setSkillDesc('');
      setSkillContent('');
      setShowAddSkill(false);
      await refreshSkills();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleRegisterMcp = async () => {
    if (!mcpSlug.trim()) return;
    setBusy(true);
    setError('');
    try {
      const headers =
        mcpTransport === 'streamable-http' && mcpSecretHeaderKey.trim() && mcpSecretHeaderVal.trim()
          ? { [mcpSecretHeaderKey.trim()]: mcpSecretHeaderVal.trim() }
          : undefined;
      const env =
        mcpTransport === 'stdio' && mcpSecretHeaderKey.trim() && mcpSecretHeaderVal.trim()
          ? { [mcpSecretHeaderKey.trim()]: mcpSecretHeaderVal.trim() }
          : undefined;
      await invokeKmRpc('mcpRegister', {
        slug: mcpSlug.trim(),
        name: mcpName.trim() || mcpSlug.trim(),
        transport: mcpTransport,
        ...(mcpTransport === 'stdio'
          ? {
              command: mcpCommand.trim(),
              args: mcpArgs
                .trim()
                .split(/\s+/)
                .filter(Boolean),
              ...(env ? { env } : {}),
            }
          : {
              url: mcpUrl.trim(),
              ...(headers ? { headers } : {}),
            }),
        autoSync: true,
      });
      setMcpSlug('');
      setMcpName('');
      setMcpCommand('');
      setMcpArgs('');
      setMcpUrl('');
      setMcpSecretHeaderKey('');
      setMcpSecretHeaderVal('');
      setShowAddMcp(false);
      await refreshMcp();
      onStatusNotice?.('外部 MCP 服务器已登记并同步工具指纹');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncMcp = async (serverId: string) => {
    setBusy(true);
    setError('');
    try {
      const res = await invokeKmRpc<{ driftedCount: number }>('mcpSyncTools', { serverId });
      await refreshMcp();
      onStatusNotice?.(
        res.driftedCount > 0 ? `发现 ${res.driftedCount} 个工具指纹漂移，已自动冻结待审阅` : '工具指纹校验通过',
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleInspectTool = async (serverId: string, toolName: string) => {
    setError('');
    try {
      const fp = await invokeKmRpc<McpToolFingerprintRecord>('mcpDescribeTool', { serverId, toolName });
      setInspectedTool(fp);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleApproveDrift = async (serverId: string, toolName: string) => {
    setBusy(true);
    setError('');
    try {
      const approved = await invokeKmRpc<McpToolFingerprintRecord>('mcpApproveDrift', { serverId, toolName });
      setInspectedTool(approved);
      await refreshMcp();
      onStatusNotice?.(`已批准工具 ${toolName} 的新指纹并恢复调用`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const driftedCount = mcpTools.filter((t) => t.status === 'schema_drifted').length;

  return (
    <div className="rk-rp-stack">
      <div className="rk-capsules">
        <button
          type="button"
          className={subTab === 'memory' ? 'rk-btn-solid' : 'rk-btn-outline'}
          onClick={() => setSubTab('memory')}
        >
          长期记忆 ({memories.length})
        </button>
        <button
          type="button"
          className={subTab === 'skills' ? 'rk-btn-solid' : 'rk-btn-outline'}
          onClick={() => setSubTab('skills')}
        >
          Skills ({skillList?.skills.length ?? 0})
        </button>
        <button
          type="button"
          className={subTab === 'mcp' ? 'rk-btn-solid' : 'rk-btn-outline'}
          onClick={() => setSubTab('mcp')}
        >
          外部 MCP ({mcpServers.length})
          {driftedCount > 0 && <span className="rk-pill-warn tabular-nums" style={{ marginLeft: 4 }}>{driftedCount}</span>}
        </button>
      </div>

      {error && <div className="rk-notice rk-notice-error">{error}</div>}

      {/* SUBTAB 1: MEMORY (A4-01) */}
      {subTab === 'memory' && (
        <>
          <div className="rk-flat-card">
            <div className="rk-approval-head">
              <strong className="rk-card-title">索引预算（Prompt Cache 稳定）</strong>
              <button type="button" className="rk-btn-outline" onClick={() => setShowAddMem((v) => !v)}>
                {showAddMem ? '收起' : '+ 新增记忆'}
              </button>
            </div>
            {memIndex && (
              <div className="rk-approval-meta tabular-nums">
                <span>
                  User: {memIndex.userBudget.sizeBytes}/{memIndex.userBudget.hardLimitBytes} B
                </span>
                <span>
                  Project: {memIndex.projectBudget.sizeBytes}/{memIndex.projectBudget.hardLimitBytes} B
                </span>
              </div>
            )}
            {memIndex?.canonicalProjectRoot && (
              <div className="font-mono rk-truncate" style={{ fontSize: 11 }} title={memIndex.canonicalProjectRoot}>
                主仓归并根: {memIndex.canonicalProjectRoot}
              </div>
            )}
            {(memIndex?.userBudget.warning || memIndex?.projectBudget.warning) && (
              <div className="rk-notice">索引已超过 4KB 软上限，建议整合精简后再继续写入（12KB 硬上限）。</div>
            )}
          </div>

          {showAddMem && (
            <div className="rk-flat-card">
              <div className="rk-capsules">
                <select
                  className="rk-select"
                  value={memScope}
                  onChange={(e) => setMemScope(e.target.value as MemoryScope)}
                >
                  <option value="project">project（项目归并）</option>
                  <option value="user">user（跨项目个人）</option>
                </select>
                <select
                  className="rk-select"
                  value={memCategory}
                  onChange={(e) => setMemCategory(e.target.value as MemoryCategory)}
                >
                  <option value="project">project</option>
                  <option value="feedback">feedback</option>
                  <option value="user">user</option>
                  <option value="reference">reference</option>
                </select>
              </div>
              <input
                className="rk-input font-mono"
                placeholder="slug 名称（如 prefer-concise-replies）"
                value={memName}
                onChange={(e) => setMemName(e.target.value)}
              />
              <input
                className="rk-input"
                placeholder="标题"
                value={memTitle}
                onChange={(e) => setMemTitle(e.target.value)}
              />
              <input
                className="rk-input"
                placeholder="一行索引摘要（决定召回命中）"
                value={memDesc}
                onChange={(e) => setMemDesc(e.target.value)}
              />
              <textarea
                className="rk-field"
                rows={3}
                placeholder="详细内容（feedback 类建议写明 Why 与 How to apply）"
                value={memBody}
                onChange={(e) => setMemBody(e.target.value)}
              />
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy || !memName.trim() || !memTitle.trim() || !memDesc.trim()}
                onClick={() => void handleSaveMemory()}
              >
                保存记忆分片
              </button>
            </div>
          )}

          <div className="rk-capsules">
            <input
              className="rk-input"
              style={{ flex: 1 }}
              placeholder="FTS5 + 中文检索长期记忆…"
              value={memQuery}
              onChange={(e) => setMemQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSearchMemory();
              }}
            />
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={() => void handleSearchMemory()}>
              检索
            </button>
            {memHits !== null && (
              <button
                type="button"
                className="rk-btn-ghost-sm"
                onClick={() => {
                  setMemQuery('');
                  setMemHits(null);
                }}
              >
                清空
              </button>
            )}
          </div>

          {memHits !== null ? (
            <div className="rk-rp-stack">
              <div className="rk-section-label">检索结果 ({memHits.length})</div>
              {memHits.map((hit) => (
                <div key={hit.id} className="rk-flat-card">
                  <div className="rk-approval-head">
                    <strong style={{ fontSize: 12.5 }}>{hit.title}</strong>
                    <span className="rk-pill font-mono">
                      {hit.scope}/{hit.category}
                    </span>
                  </div>
                  <div style={{ fontSize: 12 }}>{hit.snippet}</div>
                </div>
              ))}
              {memHits.length === 0 && <div className="rk-sb-empty-hint">未匹配到记忆条目。</div>}
            </div>
          ) : (
            <div className="rk-rp-stack">
              {memories.map((m) => (
                <details key={m.id} className="rk-flat-card">
                  <summary className="rk-approval-head" style={{ cursor: 'pointer' }}>
                    <span style={{ fontSize: 12.5, fontWeight: 500 }}>{m.title}</span>
                    <span className="rk-pill font-mono">
                      {m.scope} · {m.updatedDay}
                    </span>
                  </summary>
                  <div style={{ fontSize: 12, marginTop: 6 }}>{m.description}</div>
                  <pre className="rk-pre font-mono" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>
                    {m.body}
                  </pre>
                  <div className="rk-capsules" style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="rk-btn-danger"
                      disabled={busy}
                      onClick={() => void handleDeleteMemory(m)}
                    >
                      删除
                    </button>
                  </div>
                </details>
              ))}
              {memories.length === 0 && (
                <div className="rk-sb-empty-hint">暂无长期记忆；采用懒创建机制，写入首条前不建空目录或空 FTS 表。</div>
              )}
            </div>
          )}
        </>
      )}

      {/* SUBTAB 2: SKILLS (A4-02) */}
      {subTab === 'skills' && (
        <>
          {skillList?.canonicalProjectRoot && (
            <div className="rk-flat-card">
              <div className="rk-approval-head">
                <strong className="rk-card-title">项目技能信任门禁（KM-04）</strong>
                <span className={skillList.projectTrusted ? 'rk-pill-ok' : 'rk-pill-warn'}>
                  {skillList.projectTrusted ? '已信任' : '未信任'}
                </span>
              </div>
              <div className="font-mono rk-truncate" style={{ fontSize: 11 }} title={skillList.canonicalProjectRoot}>
                {skillList.canonicalProjectRoot}
              </div>
              {!skillList.projectTrusted && skillList.untrustedProjectSkillCount > 0 && (
                <div style={{ fontSize: 12 }}>
                  检测到仓库 `.rakko/skills/` 中有 {skillList.untrustedProjectSkillCount} 个技能，默认已拦截不加载。确认仓库可信后再启用：
                </div>
              )}
              <div className="rk-capsules">
                {!skillList.projectTrusted ? (
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={busy}
                    onClick={() => void handleToggleProjectTrust(true)}
                  >
                    信任此仓库 Skills
                  </button>
                ) : (
                  <button
                    type="button"
                    className="rk-btn-outline"
                    disabled={busy}
                    onClick={() => void handleToggleProjectTrust(false)}
                  >
                    撤销信任
                  </button>
                )}
                <button type="button" className="rk-btn-outline" onClick={() => setShowAddSkill((v) => !v)}>
                  {showAddSkill ? '收起' : '+ 新建工作区 Skill'}
                </button>
              </div>
            </div>
          )}

          {showAddSkill && (
            <div className="rk-flat-card">
              <input
                className="rk-input font-mono"
                placeholder="slug（如 code-review-checklist）"
                value={skillSlug}
                onChange={(e) => setSkillSlug(e.target.value)}
              />
              <input
                className="rk-input"
                placeholder="名称"
                value={skillName}
                onChange={(e) => setSkillName(e.target.value)}
              />
              <input
                className="rk-input"
                placeholder="一行触发说明（注入 3KB 渐进清单）"
                value={skillDesc}
                onChange={(e) => setSkillDesc(e.target.value)}
              />
              <textarea
                className="rk-field font-mono"
                rows={4}
                placeholder="# SKILL.md 完整操作手册"
                value={skillContent}
                onChange={(e) => setSkillContent(e.target.value)}
              />
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy || !skillSlug.trim() || !skillDesc.trim() || !skillContent.trim()}
                onClick={() => void handleSaveSkill()}
              >
                保存工作区技能
              </button>
            </div>
          )}

          {skillList && (
            <div className="rk-approval-meta tabular-nums">
              <span>
                渐进清单预算: {skillList.rosterBytes}/{skillList.rosterBudgetBytes} B
              </span>
              {skillList.truncatedCount > 0 && <span>超额折叠 {skillList.truncatedCount} 项</span>}
            </div>
          )}

          {(skillList?.skills ?? []).map((sk) => (
            <div key={sk.slug} className="rk-flat-card">
              <div className="rk-approval-head">
                <strong className="font-mono" style={{ fontSize: 12.5 }}>
                  {sk.slug}
                </strong>
                <span className="rk-pill">{sk.layer}</span>
              </div>
              <div style={{ fontSize: 12 }}>{sk.description}</div>
              <div className="rk-capsules">
                <button
                  type="button"
                  className="rk-btn-outline"
                  onClick={() =>
                    void invokeKmRpc<SkillDocument>('loadSkill', { slug: sk.slug, workingDir })
                      .then(setSelectedSkill)
                      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                  }
                >
                  查看 SKILL.md
                </button>
                {sk.layer === 'workspace' && (
                  <button
                    type="button"
                    className="rk-btn-danger"
                    onClick={() =>
                      void invokeKmRpc('deleteWorkspaceSkill', { slug: sk.slug })
                        .then(() => {
                          if (selectedSkill?.slug === sk.slug) setSelectedSkill(null);
                          return refreshSkills();
                        })
                        .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                    }
                  >
                    删除
                  </button>
                )}
              </div>
            </div>
          ))}

          {selectedSkill && (
            <div className="rk-flat-card">
              <div className="rk-approval-head">
                <strong className="font-mono">{selectedSkill.slug}/SKILL.md</strong>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => setSelectedSkill(null)}>
                  关闭
                </button>
              </div>
              <pre className="rk-pre font-mono" style={{ whiteSpace: 'pre-wrap' }}>
                {selectedSkill.content}
              </pre>
            </div>
          )}
        </>
      )}

      {/* SUBTAB 3: EXTERNAL MCP GATEWAY (A4-03) */}
      {subTab === 'mcp' && (
        <>
          <div className="rk-approval-head">
            <div className="rk-section-label">已托管外部 MCP 服务器 ({mcpServers.length})</div>
            <button type="button" className="rk-btn-outline" onClick={() => setShowAddMcp((v) => !v)}>
              {showAddMcp ? '收起' : '+ 注册 MCP'}
            </button>
          </div>

          {showAddMcp && (
            <div className="rk-flat-card">
              <div className="rk-capsules">
                <input
                  className="rk-input font-mono"
                  style={{ flex: 1 }}
                  placeholder="slug（如 github）"
                  value={mcpSlug}
                  onChange={(e) => setMcpSlug(e.target.value)}
                />
                <select
                  className="rk-select"
                  value={mcpTransport}
                  onChange={(e) => setMcpTransport(e.target.value as 'stdio' | 'streamable-http')}
                >
                  <option value="streamable-http">streamable-http</option>
                  <option value="stdio">stdio</option>
                </select>
              </div>
              <input
                className="rk-input"
                placeholder="显示名称"
                value={mcpName}
                onChange={(e) => setMcpName(e.target.value)}
              />
              {mcpTransport === 'streamable-http' ? (
                <input
                  className="rk-input font-mono"
                  placeholder="https://example.com/mcp"
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                />
              ) : (
                <>
                  <input
                    className="rk-input font-mono"
                    placeholder="命令（如 npx / node）"
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                  />
                  <input
                    className="rk-input font-mono"
                    placeholder="参数（空格分隔）"
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                  />
                </>
              )}
              <div className="rk-capsules">
                <input
                  className="rk-input font-mono"
                  style={{ flex: 1 }}
                  placeholder={mcpTransport === 'stdio' ? '加密环境变量名（可选）' : '加密 Header 名（如 Authorization）'}
                  value={mcpSecretHeaderKey}
                  onChange={(e) => setMcpSecretHeaderKey(e.target.value)}
                />
                <input
                  type="password"
                  className="rk-input font-mono"
                  style={{ flex: 1 }}
                  placeholder="凭据值（AES-256-GCM 落盘）"
                  value={mcpSecretHeaderVal}
                  onChange={(e) => setMcpSecretHeaderVal(e.target.value)}
                />
              </div>
              <button
                type="button"
                className="rk-btn-solid"
                disabled={busy || !mcpSlug.trim()}
                onClick={() => void handleRegisterMcp()}
              >
                登记并校验工具指纹
              </button>
            </div>
          )}

          {mcpServers.map((srv) => (
            <div key={srv.id} className="rk-flat-card">
              <div className="rk-approval-head">
                <strong className="rk-card-title">
                  {srv.name} <span className="font-mono">({srv.slug})</span>
                </strong>
                <span className={srv.driftedToolCount > 0 ? 'rk-pill-warn' : 'rk-pill-ok'}>
                  {srv.driftedToolCount > 0 ? `${srv.driftedToolCount} 漂移冻结` : `${srv.toolCount} 工具`}
                </span>
              </div>
              <div className="rk-approval-meta font-mono rk-truncate">
                <span>{srv.transport}</span>
                <span>{srv.transport === 'stdio' ? srv.command : srv.url}</span>
                {srv.hasSecrets && <span>凭据已加密</span>}
              </div>
              {srv.lastError && <div className="rk-notice rk-notice-error">{srv.lastError}</div>}
              <div className="rk-capsules">
                <button
                  type="button"
                  className="rk-btn-outline"
                  disabled={busy}
                  onClick={() => void handleSyncMcp(srv.id)}
                >
                  重新同步指纹
                </button>
                <button
                  type="button"
                  className="rk-btn-danger"
                  disabled={busy}
                  onClick={() =>
                    void invokeKmRpc('mcpDeleteServer', { serverId: srv.id })
                      .then(() => refreshMcp())
                      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                  }
                >
                  移除
                </button>
              </div>
            </div>
          ))}

          {mcpTools.length > 0 && (
            <div className="rk-rp-stack">
              <div className="rk-section-label">外部工具清单与防投毒指纹 ({mcpTools.length})</div>
              {mcpTools.map((t) => (
                <div key={`${t.serverId}:${t.toolName}`} className="rk-flat-card">
                  <div className="rk-approval-head">
                    <span className="font-mono" style={{ fontSize: 12 }}>
                      {t.qualifiedName}
                    </span>
                    <span className={t.status === 'schema_drifted' ? 'rk-pill-warn' : 'rk-pill-ok'}>
                      {t.status === 'schema_drifted' ? '漂移已冻结' : '已校验'}
                    </span>
                  </div>
                  <div style={{ fontSize: 12 }}>{t.shortDescription}</div>
                  <div className="rk-capsules">
                    <button
                      type="button"
                      className="rk-btn-ghost-sm"
                      onClick={() => void handleInspectTool(t.serverId, t.toolName)}
                    >
                      {t.status === 'schema_drifted' ? '审阅漂移 Diff' : '查看 Schema'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {inspectedTool && (
            <div className="rk-flat-card">
              <div className="rk-approval-head">
                <strong className="font-mono">
                  {inspectedTool.serverSlug}.{inspectedTool.toolName}
                </strong>
                <button type="button" className="rk-btn-ghost-sm" onClick={() => setInspectedTool(null)}>
                  关闭
                </button>
              </div>
              <div className="font-mono" style={{ fontSize: 11 }}>
                Approved SHA-256: {inspectedTool.sha256.slice(0, 16)}…
              </div>
              <div style={{ fontSize: 12 }}>{inspectedTool.description}</div>
              {inspectedTool.status === 'schema_drifted' && (
                <>
                  <div className="rk-notice rk-notice-error">
                    工具描述或参数 Schema 发生未授权变更（防 MCP Tool Poisoning 已冻结调用）。
                  </div>
                  <div className="font-mono" style={{ fontSize: 11 }}>
                    Drifted SHA-256: {inspectedTool.driftedSha256?.slice(0, 16)}…
                  </div>
                  <pre className="rk-pre font-mono" style={{ whiteSpace: 'pre-wrap' }}>
                    {inspectedTool.driftedDescription}
                  </pre>
                  <button
                    type="button"
                    className="rk-btn-solid"
                    disabled={busy}
                    onClick={() => void handleApproveDrift(inspectedTool.serverId, inspectedTool.toolName)}
                  >
                    确认安全并批准新指纹
                  </button>
                </>
              )}
            </div>
          )}

          {mcpServers.length === 0 && (
            <div className="rk-sb-empty-hint">
              尚未登记外部 MCP 服务器。登记后凭据加密隔离，工具描述变更会自动触发 SHA-256 冻结告警。
            </div>
          )}
        </>
      )}
    </div>
  );
}
