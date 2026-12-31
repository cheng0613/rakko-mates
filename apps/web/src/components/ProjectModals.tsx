import type {
  ProjectDeploymentTarget,
  TeammateRoleCategory,
  WorkflowRecord,
  WorkspaceDriverCapability,
  WorkspaceDriverKind,
} from '@rakko/contracts';
import type { ProjectSummary, QuickProjectSettingsState, RenameModalState } from '../app-types.js';

export function RenameModal({
  modal,
  onChange,
  onClose,
  onSubmit,
}: {
  modal: RenameModalState | null;
  onChange: (next: RenameModalState) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}) {
  if (!modal) return null;
  return (
    <div className="rk-modal-backdrop" onClick={onClose}>
      <div className="rk-modal-card" style={{ width: 400 }} onClick={(e) => e.stopPropagation()}>
        <div className="rk-approval-head">
          <strong className="rk-card-title">{modal.kind === 'session' ? '重命名任务会话' : '重命名项目'}</strong>
        </div>
        <input
          autoFocus
          className="rk-field"
          value={modal.value}
          onChange={(e) => onChange({ ...modal, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void onSubmit();
          }}
        />
        <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="rk-btn-outline" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="rk-btn-solid"
            disabled={!modal.value.trim()}
            onClick={() => void onSubmit()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

export function ProjectQuickSettingsModal({
  settingsProject,
  driverCapabilities,
  onChange,
  onClose,
  onSave,
}: {
  settingsProject: QuickProjectSettingsState | null;
  driverCapabilities: WorkspaceDriverCapability[];
  onChange: (next: QuickProjectSettingsState) => void;
  onClose: () => void;
  onSave: (project: QuickProjectSettingsState) => Promise<void>;
}) {
  if (!settingsProject) return null;
  return (
    <div className="rk-modal-backdrop" onClick={onClose}>
      <div className="rk-modal-card" style={{ width: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="rk-approval-head">
          <strong className="rk-card-title">项目设置</strong>
          <span className="rk-pill">
            {settingsProject.sourceKind === 'git_repo' ? '云端 Git 仓库' : '本地目录'}
          </span>
        </div>
        <div className="rk-ws-path-box font-mono">{settingsProject.repoUrl || settingsProject.rootPath}</div>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
          <span>项目名称</span>
          <input
            className="rk-field"
            value={settingsProject.name}
            onChange={(e) => onChange({ ...settingsProject, name: e.target.value })}
          />
        </label>
        <div className="rk-form-row">
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
            <span>默认执行驱动</span>
            <select
              className="rk-field"
              value={settingsProject.defaultDriver}
              onChange={(e) =>
                onChange({ ...settingsProject, defaultDriver: e.target.value as WorkspaceDriverKind })
              }
            >
              <option value="local_worktree">本地 Worktree</option>
              <option
                value="docker_sandbox"
                disabled={!driverCapabilities.find((c) => c.kind === 'docker_sandbox')?.available}
              >
                Docker 沙箱
              </option>
            </select>
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12, color: 'var(--text-secondary)' }}>
            <span>默认分支</span>
            <input
              className="rk-field font-mono"
              value={settingsProject.defaultBranch}
              onChange={(e) => onChange({ ...settingsProject, defaultBranch: e.target.value })}
            />
          </label>
        </div>
        <div className="rk-capsules" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="rk-btn-outline" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="rk-btn-solid"
            disabled={!settingsProject.name.trim()}
            onClick={() => void onSave(settingsProject)}
          >
            保存设置
          </button>
        </div>
      </div>
    </div>
  );
}

export function SaveTeammateModal({
  open,
  busy,
  slug,
  name,
  role,
  prompt,
  onSlugChange,
  onNameChange,
  onRoleChange,
  onPromptChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  busy: boolean;
  slug: string;
  name: string;
  role: TeammateRoleCategory;
  prompt: string;
  onSlugChange: (v: string) => void;
  onNameChange: (v: string) => void;
  onRoleChange: (v: TeammateRoleCategory) => void;
  onPromptChange: (v: string) => void;
  onClose: () => void;
  onSubmit: () => Promise<void>;
}) {
  if (!open) return null;
  return (
    <div
      className="rk-cmd-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="沉淀为 AI 伙伴"
      onClick={() => !busy && onClose()}
    >
      <div className="rk-wizard-modal" style={{ maxWidth: 460 }} onClick={(e) => e.stopPropagation()}>
        <div className="rk-approval-head">
          <strong style={{ fontSize: 14.5 }}>沉淀为可复用 AI 伙伴（Workspace 伙伴池）</strong>
          <button type="button" className="rk-btn-ghost-sm" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="rk-rp-stack" style={{ marginTop: 10 }}>
          <div className="rk-form-row">
            <label className="rk-wf-field-label" style={{ flex: 1 }}>
              <span>Slug 标识</span>
              <input
                className="rk-field font-mono"
                value={slug}
                onChange={(e) => onSlugChange(e.target.value)}
                placeholder="coding-expert"
              />
            </label>
            <label className="rk-wf-field-label" style={{ flex: 1 }}>
              <span>伙伴名称</span>
              <input
                className="rk-field"
                value={name}
                onChange={(e) => onNameChange(e.target.value)}
                placeholder="全栈编码专家"
              />
            </label>
          </div>
          <label className="rk-wf-field-label">
            <span>角色分类</span>
            <select
              className="rk-field"
              value={role}
              onChange={(e) => onRoleChange(e.target.value as TeammateRoleCategory)}
            >
              <option value="developer">developer（研发编码）</option>
              <option value="lead">lead（架构统筹）</option>
              <option value="reviewer">reviewer（代码审查）</option>
              <option value="tester">tester（测试验收）</option>
              <option value="analyst">analyst（需求分析）</option>
              <option value="custom">custom（自定义专家）</option>
            </select>
          </label>
          <label className="rk-wf-field-label">
            <span>职责与 Prompt</span>
            <textarea
              className="rk-field"
              rows={3}
              value={prompt}
              onChange={(e) => onPromptChange(e.target.value)}
            />
          </label>
          <div className="rk-approval-head">
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              保存后在任意项目 SOP 编排时将被优先检索复用
            </span>
            <button
              type="button"
              className="rk-btn-solid"
              disabled={busy || !slug.trim() || !name.trim()}
              onClick={() => void onSubmit()}
            >
              {busy ? '保存中…' : '保存为伙伴'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function LateProjectSettingsModal({
  open,
  project,
  busy,
  name,
  deployment,
  driver,
  repoUrl,
  branch,
  workflows,
  boundWorkflowIds,
  onNameChange,
  onDeploymentChange,
  onDriverChange,
  onRepoUrlChange,
  onBranchChange,
  onToggleWorkflowBinding,
  onClose,
  onSave,
}: {
  open: boolean;
  project?: ProjectSummary;
  busy: boolean;
  name: string;
  deployment: ProjectDeploymentTarget;
  driver: WorkspaceDriverKind;
  repoUrl: string;
  branch: string;
  workflows: WorkflowRecord[];
  boundWorkflowIds: string[];
  onNameChange: (v: string) => void;
  onDeploymentChange: (v: ProjectDeploymentTarget) => void;
  onDriverChange: (v: WorkspaceDriverKind) => void;
  onRepoUrlChange: (v: string) => void;
  onBranchChange: (v: string) => void;
  onToggleWorkflowBinding: (workflowId: string, currentlyBound: boolean) => Promise<void>;
  onClose: () => void;
  onSave: () => Promise<void>;
}) {
  if (!open || !project) return null;
  return (
    <div
      className="rk-cmd-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="rk-cmd-dialog" style={{ maxWidth: 560, padding: 18 }}>
        <div className="rk-approval-head" style={{ marginBottom: 12 }}>
          <strong style={{ fontSize: 15 }}>项目设置 · {project.name}</strong>
          <button type="button" className="rk-btn-ghost-sm" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="rk-rp-stack" style={{ gap: 10 }}>
          <label className="rk-wf-field-label">
            <span>项目名称</span>
            <input className="rk-field" value={name} onChange={(e) => onNameChange(e.target.value)} />
          </label>
          <div className="rk-form-row" style={{ gap: 8 }}>
            <label className="rk-wf-field-label" style={{ flex: 1 }}>
              <span>运行形态（本机 ↔ 多租户云端）</span>
              <select
                className="rk-field"
                value={deployment}
                onChange={(e) => onDeploymentChange(e.target.value as ProjectDeploymentTarget)}
              >
                <option value="local">本机 Solo 运行 (local)</option>
                <option value="cloud_ready">远端 / 云端多租户就绪 (cloud_ready)</option>
              </select>
            </label>
            <label className="rk-wf-field-label" style={{ flex: 1 }}>
              <span>默认执行驱动</span>
              <select
                className="rk-field"
                value={driver}
                onChange={(e) => onDriverChange(e.target.value as WorkspaceDriverKind)}
              >
                <option value="local_worktree">本机 Worktree</option>
                <option value="docker_sandbox">Docker 容器沙箱</option>
                <option value="cloud_runner">云端执行池 (Stage D)</option>
                <option value="ssh">远端 SSH 节点 (Stage D)</option>
              </select>
            </label>
          </div>
          <div className="rk-form-row" style={{ gap: 8 }}>
            <label className="rk-wf-field-label" style={{ flex: 2 }}>
              <span>关联 GitLab / GitHub 仓库（支持后期随时补配）</span>
              <input
                className="rk-field font-mono"
                placeholder="https://gitlab.company.com/team/project.git"
                value={repoUrl}
                onChange={(e) => onRepoUrlChange(e.target.value)}
              />
            </label>
            <label className="rk-wf-field-label" style={{ flex: 1 }}>
              <span>默认分支</span>
              <input
                className="rk-field font-mono"
                value={branch}
                onChange={(e) => onBranchChange(e.target.value)}
              />
            </label>
          </div>
          <div className="rk-wf-field-label">
            <span>关联绑定 SOP 流程（独立 wf_* ID 绑定，可复用多条）</span>
            <div className="rk-chip-picker">
              {workflows.length === 0 ? (
                <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>暂无可用 SOP 流程</span>
              ) : (
                workflows.map((wf) => {
                  const isOwned = wf.projectId === project.id;
                  const isBound = isOwned || boundWorkflowIds.includes(wf.id);
                  return (
                    <button
                      key={wf.id}
                      type="button"
                      className={`rk-chip-toggle font-mono${isBound ? ' selected' : ''}`}
                      disabled={isOwned || busy}
                      title={isOwned ? '项目自有流程' : isBound ? '点击解绑' : '点击按独立 ID 绑定到本项目'}
                      onClick={() => void onToggleWorkflowBinding(wf.id, isBound)}
                    >
                      @{wf.slug} ({wf.id.slice(-6)})
                    </button>
                  );
                })
              )}
            </div>
          </div>
          <div className="rk-approval-head" style={{ marginTop: 6 }}>
            <span style={{ fontSize: 11.5, color: 'var(--text-tertiary)' }}>
              项目 ID：<code className="font-mono">{project.id}</code>
            </span>
            <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void onSave()}>
              {busy ? '保存中…' : '保存项目设置'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ProjectArchivalModal({
  target,
  busy,
  createSnapshot,
  summaryNote,
  onCreateSnapshotChange,
  onSummaryNoteChange,
  onClose,
  onConfirm,
}: {
  target: ProjectSummary | null;
  busy: boolean;
  createSnapshot: boolean;
  summaryNote: string;
  onCreateSnapshotChange: (v: boolean) => void;
  onSummaryNoteChange: (v: string) => void;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  if (!target) return null;
  return (
    <div
      className="rk-cmd-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="rk-cmd-dialog" style={{ maxWidth: 460, padding: 18 }}>
        <div className="rk-approval-head" style={{ marginBottom: 10 }}>
          <strong style={{ fontSize: 15 }}>归档项目 · {target.name}</strong>
          <button type="button" className="rk-btn-ghost-sm" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="rk-rp-stack" style={{ gap: 10 }}>
          <label className="rk-capsules" style={{ fontSize: 12.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={createSnapshot}
              onChange={(e) => onCreateSnapshotChange(e.target.checked)}
            />
            <span>自动生成结项归档总结（wiki/outputs/）并固化不可变快照</span>
          </label>
          <textarea
            className="rk-field"
            rows={3}
            placeholder="结项归档说明（可选，将写入结项总结页供其他项目跨库查阅）…"
            value={summaryNote}
            onChange={(e) => onSummaryNoteChange(e.target.value)}
          />
          <div className="rk-approval-head">
            <button type="button" className="rk-btn-outline" disabled={busy} onClick={onClose}>
              取消
            </button>
            <button type="button" className="rk-btn-solid" disabled={busy} onClick={() => void onConfirm()}>
              {busy ? '归档固化中…' : '确认归档'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
