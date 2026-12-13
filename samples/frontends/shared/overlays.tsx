import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  Asterisk, Check, ChevronRight, CircleHelp, Files, FolderOpen, Plus, Settings, ShieldAlert, X,
} from 'lucide-react';
import type { Attachment, EntityProfile, Snapshot } from '../../../src/core/types.js';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { ContextPanel, WorkPanel } from '../../../src/frontend/context/index.js';
import { Markdown } from '../../../src/frontend/conversation/MarkdownView.js';
import { submissionId, type Submission } from '../../../src/frontend/conversation/shared.js';
import { EntityBadge, EntityForm, OnboardingView } from '../../../src/frontend/entities.js';
import { PluginsPanel, SettingsPanel } from '../../../src/frontend/settings/index.js';
import type { OverlayKind, useNexusShell } from './runtime.js';
import './overlays.css';

export type ShellApi = ReturnType<typeof useNexusShell>;

const overlayTitles: Record<Exclude<OverlayKind, null>, string> = {
  settings: '宿主设置与数据主权',
  plugins: '插件、记忆与扩展能力',
  context: '上下文透视、原则与诊断',
  work: '后台工作、子代理与文件变更',
  artifact: '产物阅览',
  entities: '个体档案管理',
  'entity-create': '创建新个体',
  'entity-rename': '编辑个体名称与标识色',
  projects: '切换项目工作区',
  'new-work': '新建后台工作',
  notifications: '通知中心',
};

function NewWorkForm({
  shell, host, attachments, onCreated, onClose,
}: {
  shell: ShellApi; host: FrontendHost; attachments: Attachment[];
  onCreated: (id: string) => void; onClose: () => void;
}) {
  const state = shell.state!;
  const [directory, setDirectory] = useState(state.settings.workspace);
  const [transferred, setTransferred] = useState<Attachment[]>(attachments);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');
  const submission = useRef<Submission>(undefined);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setError('');
    setBusy(true);
    try {
      const input = {
        title: data.get('title'),
        text: data.get('text'),
        constraints: data.get('constraints'),
        modelId: data.get('modelId') || undefined,
        mode: data.get('mode'),
        workspace: directory.trim() || undefined,
        attachmentIds: transferred.map(file => file.id),
      };
      const { id } = await host.channel.call<{ id: string }>('run.create', {
        ...input, requestId: submissionId(submission, input),
      });
      submission.current = undefined;
      await shell.reload();
      onCreated(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function pickFolder() {
    setChoosing(true);
    try {
      const res = await host.channel.call<{ path: string | null }>('desktop.folder.pick', { initial: directory });
      if (res.path) setDirectory(res.path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChoosing(false);
    }
  }

  return (
    <form className="new-work-form" onSubmit={e => void submit(e)}>
      <div className="fields">
        <label className="field full"><span>工作名称</span><input name="title" required maxLength={240} autoFocus /></label>
        <label className="field"><span>模型</span>
          <select name="modelId">
            <option value="">使用默认模型</option>
            {state.models.map(m => <option key={m.id} value={m.id}>{m.label || m.model}</option>)}
          </select>
        </label>
        <label className="field"><span>工作模式</span>
          <select name="mode" defaultValue="execute">
            <option value="execute">执行</option>
            <option value="inspect">只读调查</option>
          </select>
        </label>
        <label className="field full"><span>任务目标</span><textarea name="text" rows={4} required placeholder="描述希望后台独立完成的工作" /></label>
        <label className="field full"><span>约束（可选）</span><textarea name="constraints" rows={2} /></label>
        <div className="field full">
          <label className="field"><span>工作区目录</span><input value={directory} onChange={e => setDirectory(e.target.value)} /></label>
          <button className="button small" type="button" onClick={() => void pickFolder()} disabled={choosing || busy}>
            <FolderOpen size={15} />{choosing ? '等待选择…' : '选择文件夹'}
          </button>
        </div>
      </div>
      {transferred.length > 0 && (
        <div className="actions" aria-label="转交的附件">
          {transferred.map(file => (
            <button key={file.id} type="button" className="button small"
              onClick={() => setTransferred(fs => fs.filter(f => f.id !== file.id))}>
              <Files size={14} />{file.name}<X size={13} />
            </button>
          ))}
        </div>
      )}
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="actions">
        <button className="button primary" type="submit" disabled={busy}>{busy ? '正在创建…' : '开始后台工作'}</button>
        <button className="button" type="button" onClick={onClose}>取消</button>
      </div>
    </form>
  );
}

export function BootGate({
  host, shell, brandTitle, children,
}: {
  host: FrontendHost; shell: ShellApi; brandTitle: string; children: (state: Snapshot) => ReactNode;
}) {
  if (!shell.state) {
    return (
      <div className="pack-boot-view">
        <Asterisk size={28} />
        <h1>{brandTitle}</h1>
        <p role={shell.error ? 'alert' : 'status'} className={shell.error ? 'error-text' : 'muted'}>
          {shell.error || '正在连接本地 Nexus 服务…'}
        </p>
        {shell.error && <button type="button" className="button" onClick={() => void shell.reload()}>重新连接</button>}
      </div>
    );
  }
  if (shell.state.needsOnboarding) {
    return (
      <OnboardingView create={async input => {
        await host.channel.call('entity.create', input);
        await shell.reload();
      }} />
    );
  }
  return <>{children(shell.state)}</>;
}

export function NexusOverlays({
  host, shell, subtitle, onOpenWorkInStage,
}: {
  host: FrontendHost;
  shell: ShellApi;
  subtitle?: string;
  onOpenWorkInStage?: (id: string) => void;
}) {
  const state = shell.state;
  const [busy, setBusy] = useState(false);
  const [entityError, setEntityError] = useState('');
  const overlay = shell.overlay;
  const close = () => { if (!busy) shell.setOverlay(null); };

  useEffect(() => {
    if (!overlay) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) {
        close();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [overlay, busy]);

  if (!state) return null;
  const entity = state.entity;
  const workspace = state.settings.workspace;
  const panelProps = {
    channel: host.channel, state, notify: shell.notify, reload: shell.reload, workId: shell.workId,
  };
  const settingsProps = {
    host, state, notify: shell.notify, reload: shell.reload,
  };

  async function manageEntity(action: string, input: unknown) {
    setBusy(true);
    setEntityError('');
    try {
      const res = await host.channel.call<EntityProfile>(action, input);
      await shell.reload();
      shell.setOverlay(null);
      if (shell.hasPendingRuns && entity && (action === 'entity.switch' || action === 'entity.create')) {
        shell.notify(`已暂停 ${entity.name}，切换至 ${res.name}`, 'success', res.id);
      }
    } catch (err) {
      setEntityError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function applyProject(action: string, input: unknown) {
    setBusy(true);
    try {
      await host.channel.call(action, input);
      await shell.reload();
      shell.setOverlay(null);
    } catch (err) {
      shell.notify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  const navButtons: { id: Exclude<OverlayKind, null>; label: string }[] = [
    { id: 'context', label: '上下文' },
    ...(host.platform === 'desktop' ? [{ id: 'work' as const, label: '后台工作' }] : []),
    { id: 'plugins', label: '插件与记忆' },
    { id: 'settings', label: '设置与备份' },
    { id: 'entities', label: '个体管理' },
  ];

  const isWide = overlay === 'settings' || overlay === 'plugins' || overlay === 'context' || overlay === 'work' || overlay === 'artifact';

  return (
    <>
      {overlay && (
        <div className="pack-overlay-backdrop" role="dialog" aria-modal="true" aria-label={overlayTitles[overlay]}
          onClick={e => { if (e.target === e.currentTarget) close(); }}>
          <section className={`pack-overlay-sheet${isWide ? ' is-wide' : ''}`}>
            <header className="pack-overlay-head">
              <div className="pack-overlay-title-wrap">
                {subtitle && <span className="pack-overlay-kicker">{subtitle}</span>}
                <h2>{overlayTitles[overlay]}</h2>
              </div>
              {isWide && (
                <nav className="pack-overlay-nav" aria-label="快捷切换面板">
                  {navButtons.map(item => (
                    <button key={item.id} type="button"
                      className={overlay === item.id ? 'is-active' : undefined}
                      onClick={() => shell.setOverlay(item.id)}>
                      {item.label}
                    </button>
                  ))}
                </nav>
              )}
              <button type="button" className="icon-button pack-overlay-close" aria-label="关闭面板" onClick={close}>
                <X size={18} />
              </button>
            </header>

            <div className="pack-overlay-body">
              {overlay === 'settings' && <SettingsPanel {...settingsProps} open={true} />}
              {overlay === 'plugins' && <PluginsPanel key={state.epoch} {...settingsProps} />}
              {overlay === 'context' && <ContextPanel {...panelProps} />}
              {overlay === 'work' && (
                <WorkPanel
                  {...panelProps}
                  onOpenWork={id => {
                    shell.setWorkId(id);
                    onOpenWorkInStage?.(id);
                  }}
                  onNewWork={() => shell.openNewWork([])}
                  onRemovingWork={shell.removingWork}
                  onRemovedWork={shell.removedWork}
                  onSettings={() => shell.setOverlay('settings')}
                />
              )}
              {overlay === 'artifact' && shell.artifact && (
                <section className="artifact-panel">
                  <h3>{shell.artifact.title}</h3>
                  {shell.artifact.kind === 'code'
                    ? <div className="artifact-source">{shell.artifact.language && <span className="pill">{shell.artifact.language}</span>}<pre><code>{shell.artifact.content}</code></pre></div>
                    : <Markdown text={shell.artifact.content} />}
                </section>
              )}

              {overlay === 'entities' && entity && (
                <div className="stack">
                  {shell.hasPendingRuns && <p className="muted">切换个体时会暂停「{entity.name}」正在运行的任务。</p>}
                  <div className="project-choice-list">
                    {state.entities?.map(item => (
                      <button key={item.id} type="button" className="project-choice entity-choice" disabled={busy}
                        aria-current={item.id === entity.id ? 'true' : undefined}
                        onClick={() => item.id === entity.id ? close() : void manageEntity('entity.switch', { id: item.id })}>
                        <EntityBadge {...item} />
                        <strong className="truncate">{item.name}</strong>
                        {item.id === entity.id && <Check size={16} aria-label="当前个体" />}
                      </button>
                    ))}
                  </div>
                  {entityError && <p className="error-text" role="alert">{entityError}</p>}
                  <div className="actions">
                    <button type="button" className="button primary" disabled={busy} onClick={() => shell.setOverlay('entity-create')}>
                      <Plus size={15} />创建新个体
                    </button>
                    <button type="button" className="button" disabled={busy} onClick={() => shell.setOverlay('entity-rename')}>
                      编辑名称与标识色
                    </button>
                    <button type="button" className="button danger" disabled={busy} onClick={() => {
                      if (window.confirm(`将永久删除「${entity.name}」的全部对话、记忆、工作和提醒，不影响其他个体与共享模型配置。`)) {
                        void manageEntity('entity.remove', { id: entity.id, confirmed: true });
                      }
                    }}>删除当前个体</button>
                  </div>
                </div>
              )}

              {overlay === 'entity-create' && (
                <EntityForm action="开始相处" submit={input => manageEntity('entity.create', input)} />
              )}
              {overlay === 'entity-rename' && entity && (
                <EntityForm initial={entity} action="保存" submit={input => manageEntity('entity.rename', { ...input, id: entity.id })} />
              )}

              {overlay === 'projects' && (
                <div className="stack">
                  <div className="project-choice-list">
                    {state.projects.map(item => (
                      <button key={item.id} type="button" className="project-choice"
                        disabled={item.workspace === workspace || busy || !shell.isMainIdle}
                        onClick={() => void applyProject('project.select', { id: item.id })}>
                        <FolderOpen size={16} />
                        <span><strong>{item.name}</strong><small>{item.workspace}</small></span>
                        {item.workspace === workspace ? <Check size={16} /> : <ChevronRight size={16} />}
                      </button>
                    ))}
                    {!state.projects.length && <p className="muted">当前工作区：{workspace}</p>}
                  </div>
                  <div className="actions">
                    <button type="button" className="button" disabled={busy || !shell.isMainIdle}
                      onClick={() => void (async () => {
                        setBusy(true);
                        try {
                          const res = await host.channel.call<{ path: string | null }>('desktop.folder.pick', { initial: workspace });
                          if (res.path) await applyProject('settings.save', { workspace: res.path });
                        } catch (err) {
                          shell.notify(err instanceof Error ? err.message : String(err), 'error');
                        } finally { setBusy(false); }
                      })()}>
                      <FolderOpen size={15} />选择项目文件夹
                    </button>
                    <button type="button" className="button plain" onClick={() => shell.setOverlay('settings')}>
                      <Settings size={15} />管理常用项目
                    </button>
                  </div>
                </div>
              )}

              {overlay === 'new-work' && (
                <NewWorkForm
                  shell={shell} host={host} attachments={shell.newWorkAttachments}
                  onClose={close}
                  onCreated={id => {
                    shell.setWorkId(id);
                    shell.setOverlay(null);
                    onOpenWorkInStage?.(id);
                  }}
                />
              )}

              {overlay === 'notifications' && (
                <div className="stack">
                  <div className="notification-list">
                    {state.notifications.length ? state.notifications.map(item => (
                      <article key={item.id}>
                        <p>{item.text}</p>
                        <time className="muted" dateTime={new Date(item.at).toISOString()}>
                          {new Date(item.at).toLocaleString('zh-CN')}
                        </time>
                      </article>
                    )) : <p className="muted">暂无未读通知。</p>}
                  </div>
                  {state.notifications.length > 0 && (
                    <div className="actions">
                      <button type="button" className="button" onClick={() =>
                        void host.channel.call('notifications.clear').then(() => shell.reload()).then(close)
                          .catch(err => shell.notify(String(err), 'error'))
                      }>清空通知</button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {overlay === 'settings' && (
              <footer className="pack-overlay-foot">
                <span><ShieldAlert size={14} /> 随时可恢复官方内置界面</span>
                <button type="button" className="button small" onClick={() => void host.useDefaultFrontend()}>
                  恢复官方默认界面
                </button>
              </footer>
            )}
          </section>
        </div>
      )}

      {shell.error && (
        <div className="pack-error-banner" role="alert">
          <span>{shell.error}</span>
          <button type="button" className="button small" onClick={() => void shell.reload()}>重连</button>
        </div>
      )}

      {shell.notice && (
        <div className="workspace-toast pack-toast" role={shell.notice.kind === 'error' ? 'alert' : 'status'} data-kind={shell.notice.kind}>
          {shell.notice.kind === 'error' ? <CircleHelp size={17} /> : <Check size={17} />}
          <span>{shell.notice.message}</span>
          <button type="button" className="icon-button" aria-label="关闭提示" onClick={shell.dismissNotice}>
            <X size={15} />
          </button>
        </div>
      )}
    </>
  );
}
