import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import {
  AlertTriangle, Bell, BookOpen, Check, ChevronRight, CircleHelp, Code2, Copy,
  Feather, Files, FolderOpen, History, Layers3, MailCheck, Moon, Pencil, Plus, Puzzle,
  RefreshCw, Search, Settings, ShieldAlert, Sparkles, Sun, Trash2, Users, Wrench, X,
} from 'lucide-react';
import type { Attachment, EntityProfile, Snapshot } from '../../../src/core/types.js';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { ContextPanel, WorkPanel } from '../../../src/frontend/context/index.js';
import { Markdown } from '../../../src/frontend/conversation/MarkdownView.js';
import { isActive, submissionId, type Submission } from '../../../src/frontend/conversation/shared.js';
import { PluginsPanel, SettingsPanel } from '../../../src/frontend/settings/index.js';
import type { OverlayKind } from '../shared/runtime.js';
import { formatDaysSince, shortPath } from '../shared/runtime.js';
import { EntitySeal, type DeskShell } from './desk-artifacts.js';
import { ARCHIVAL_PIGMENTS, type DeskSoundEngine } from './desk-utils.js';

const SHEET_META: Record<Exclude<OverlayKind, null>, { kicker: string; title: string; desc: string }> = {
  context: {
    kicker: 'CONTEXT OBSERVATORY // 上下文透视台',
    title: '上下文占用、原则与请求诊断',
    desc: '检视发往模型的系统提示、工具定义、长期原则与原始请求记录',
  },
  work: {
    kicker: 'BLUEPRINT WORKSHOP // 后台工坊',
    title: '后台实验单、子代理与文件撤销',
    desc: '追踪独立并行任务步骤、审阅文件变更快照并随时安全撤销或归档',
  },
  'new-work': {
    kicker: 'WORK REQUISITION // 工程立项蓝图',
    title: '起草一份新的后台实验单',
    desc: '将复杂调研或代码改造交给独立工作流并行推进，主交流不受阻塞',
  },
  plugins: {
    kicker: 'SPECIMEN CABINET // 插件与记忆活页册',
    title: '插件能力、记忆卡片库与定时挂念',
    desc: '管理内置与自定义扩展插件、检索编排记忆卡片及配置主动唤醒权限',
  },
  settings: {
    kicker: 'ATELIER MASTER LEDGER // 书案总控设置',
    title: '服务商、权限规则、MCP 与数据主权',
    desc: '统一管理模型协议、安全审批规则、技能库、前端皮肤包与 JSONL 完整备份',
  },
  entities: {
    kicker: 'SEAL CARVING STUDIO // 个体篆刻室',
    title: '个体伙伴印章与档案切换',
    desc: '每位个体拥有完全独立的对话手稿、记忆卡盒、后台实验单与定时挂念',
  },
  'entity-create': {
    kicker: 'NEW SEAL // 篆刻新伙伴',
    title: '开启一方全新的个人书案',
    desc: '为新伙伴命名、择取印泥色泽，并写下你们的初见约定',
  },
  'entity-rename': {
    kicker: 'EDIT SEAL // 修订印章与名号',
    title: '更新当前个体的名称与印色',
    desc: '修改即刻同步至书案黄铜镇纸、活页手稿与印章徽记',
  },
  projects: {
    kicker: 'PORTFOLIO ARCHIVE // 项目卷宗匣',
    title: '切换常用工作区与代码目录',
    desc: '更换书案当前绑定的本地工作目录，或在设置中整理常用项目列表',
  },
  artifact: {
    kicker: 'MANUSCRIPT VIEWER // 手稿产物阅览室',
    title: '产物文档与源码精读',
    desc: '沉浸阅览模型生成的完整手稿或代码文件，支持一键抄录',
  },
  notifications: {
    kicker: 'CORRESPONDENCE TRAY // 书案信笺匣',
    title: '主动唤醒与系统通知信笺',
    desc: '查看定时跟进提醒、后台工作汇报及系统事件记录',
  },
};

/* ============================================================
   BESPOKE BOOT & ONBOARDING ("初启书案 · 开卷篆刻")
   ============================================================ */
function DeskSealCarverForm({
  initial, submitLabel, onSubmit, onCancel, sound, isOnboarding = false,
}: {
  initial?: EntityProfile;
  submitLabel: string;
  onSubmit: (input: { name: string; color: string; persona?: string }) => Promise<void>;
  onCancel?: () => void;
  sound: DeskSoundEngine;
  isOnboarding?: boolean;
}) {
  const [name, setName] = useState(initial?.name ?? '');
  const [color, setColor] = useState<string>(initial?.color ?? ARCHIVAL_PIGMENTS[0].hex);
  const [persona, setPersona] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const len = [...name.trim()].length;
  const activePigment = ARCHIVAL_PIGMENTS.find(p => p.hex.toLowerCase() === color.toLowerCase());

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (busy || !len || len > 40) return;
    setBusy(true);
    setError('');
    sound.waxStamp();
    try {
      await onSubmit({
        name: name.trim(),
        color,
        ...(initial ? {} : { persona: persona.trim() }),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="desk-carver-form" onSubmit={e => void handleSave(e)}>
      <div className="desk-carver-stage">
        <div className="desk-carver-preview">
          <EntitySeal name={name || '灵'} color={color} size="lg" engraved />
          <div className="desk-carver-caption">
            <strong>{name.trim() || '未落款'}的书案</strong>
            <span>{activePigment ? `${activePigment.name} · ${activePigment.desc}` : '自定义印泥色'}</span>
          </div>
        </div>
        {isOnboarding && (
          <div className="desk-carver-motto">
            <span>STUDIO DESK // FIRST EDITION</span>
            <p>每一段长期协作，都从一方专属的书案与名号开始。</p>
          </div>
        )}
      </div>

      <label className="field full">
        <span>伙伴名号</span>
        <input
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder="例如：灵、青曜、墨白…"
          required
          autoFocus
          disabled={busy}
        />
      </label>

      <div className="desk-pigment-field">
        <span className="desk-pigment-label">择取印泥色泽</span>
        <div className="desk-pigment-grid">
          {ARCHIVAL_PIGMENTS.map(p => (
            <button
              key={p.hex}
              type="button"
              className={`desk-pigment-chip${color.toLowerCase() === p.hex.toLowerCase() ? ' is-selected' : ''}`}
              onClick={() => { sound.brassTick(); setColor(p.hex); }}
              disabled={busy}
            >
              <i style={{ background: p.hex }} />
              <span><b>{p.name}</b><small>{p.desc}</small></span>
            </button>
          ))}
        </div>
      </div>

      {!initial && (
        <label className="field full">
          <span>初见约定或性格侧写（可选）</span>
          <textarea
            rows={3}
            value={persona}
            onChange={e => setPersona(e.target.value)}
            placeholder="例如：坦诚务实、偏爱清晰结构，遇到重要文件改动前先简述思路…"
            disabled={busy}
          />
        </label>
      )}

      {(error || len > 40) && (
        <p className="error-text" role="alert">{len > 40 ? '名称最多 40 个字符。' : error}</p>
      )}

      <div className="actions">
        <button type="submit" className="button primary desk-wax-cta" disabled={busy || !len || len > 40}>
          <Feather size={15} /> {busy ? '正在篆刻落印…' : submitLabel}
        </button>
        {onCancel && (
          <button type="button" className="button" disabled={busy} onClick={onCancel}>取消</button>
        )}
      </div>
    </form>
  );
}

export function DeskBootGate({
  host, shell, sound, children,
}: {
  host: FrontendHost;
  shell: DeskShell;
  sound: DeskSoundEngine;
  children: (state: Snapshot) => ReactNode;
}) {
  if (!shell.state) {
    return (
      <div className="desk-boot-stage">
        <div className="desk-boot-card">
          <svg className="desk-boot-compass" viewBox="0 0 88 88" aria-hidden="true">
            <circle cx="44" cy="44" r="36" fill="none" stroke="currentColor" strokeWidth="1" strokeDasharray="3 5" opacity="0.45" />
            <circle cx="44" cy="44" r="24" fill="none" stroke="currentColor" strokeWidth="1.2" opacity="0.7" />
            <path d="M44 10 L50 44 L44 78 L38 44 Z" fill="none" stroke="currentColor" strokeWidth="1.4" />
            <circle cx="44" cy="44" r="3.5" fill="currentColor" />
          </svg>
          <span className="desk-boot-kicker">NEXUS STUDIO DESK // 无限空间书案</span>
          <h1>正在铺展实体书案…</h1>
          <p role={shell.error ? 'alert' : 'status'} className={shell.error ? 'error-text' : 'muted'}>
            {shell.error || '正在与本地 Nexus 服务同步记忆、手稿与实验蓝图'}
          </p>
          {shell.error && (
            <button type="button" className="button primary" onClick={() => void shell.reload()}>
              <RefreshCw size={14} /> 重新连接书案
            </button>
          )}
        </div>
      </div>
    );
  }

  if (shell.state.needsOnboarding) {
    return (
      <div className="desk-boot-stage is-onboarding">
        <section className="desk-onboard-folio">
          <div className="desk-onboard-spine" aria-hidden="true">
            <span /><span /><span /><span />
          </div>
          <div className="desk-onboard-body">
            <header className="desk-onboard-head">
              <span className="desk-boot-kicker">OPENING FOLIO // 开卷篆刻</span>
              <h1>欢迎来到你的无限空间书案</h1>
              <p className="muted">在展卷之前，为第一位长期相伴的伙伴起名并定下印色。</p>
            </header>
            <DeskSealCarverForm
              isOnboarding
              submitLabel="落印启封 · 进入书案"
              sound={sound}
              onSubmit={async input => {
                await host.channel.call('entity.create', input);
                await shell.reload();
              }}
            />
          </div>
        </section>
      </div>
    );
  }

  return <>{children(shell.state)}</>;
}

/* ============================================================
   BESPOKE BLUEPRINT WORK REQUISITION FORM
   ============================================================ */
function DeskNewWorkBlueprint({
  shell, host, attachments, sound, onCreated, onClose,
}: {
  shell: DeskShell;
  host: FrontendHost;
  attachments: Attachment[];
  sound: DeskSoundEngine;
  onCreated: (id: string) => void;
  onClose: () => void;
}) {
  const state = shell.state!;
  const [mode, setMode] = useState<'execute' | 'inspect'>('execute');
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
    sound.waxStamp();
    try {
      const input = {
        title: data.get('title'),
        text: data.get('text'),
        constraints: data.get('constraints'),
        modelId: data.get('modelId') || undefined,
        mode,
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
    <form className="desk-blueprint-form" onSubmit={e => void submit(e)}>
      <div className="desk-mode-cards" role="radiogroup" aria-label="工作模式">
        <button type="button" className={`desk-mode-card${mode === 'execute' ? ' is-active' : ''}`}
          onClick={() => { sound.brassTick(); setMode('execute'); }}>
          <Wrench size={17} />
          <div>
            <strong>执行工坊模式</strong>
            <small>允许编辑代码、运行命令与验证修复（受权限规则保护）</small>
          </div>
          {mode === 'execute' && <span className="desk-mode-stamp">选定</span>}
        </button>
        <button type="button" className={`desk-mode-card${mode === 'inspect' ? ' is-active' : ''}`}
          onClick={() => { sound.brassTick(); setMode('inspect'); }}>
          <Search size={17} />
          <div>
            <strong>只读勘察模式</strong>
            <small>仅阅读分析工作区与输出调研报告，不改动任何文件</small>
          </div>
          {mode === 'inspect' && <span className="desk-mode-stamp">选定</span>}
        </button>
      </div>

      <div className="fields">
        <label className="field full">
          <span>实验单标题</span>
          <input name="title" required maxLength={240} autoFocus placeholder="例如：梳理认证模块边界与单测补全" />
        </label>
        <label className="field">
          <span>指定生成模型</span>
          <select name="modelId">
            <option value="">跟随主交流默认模型</option>
            {state.models.map(m => <option key={m.id} value={m.id}>{m.label || m.model}</option>)}
          </select>
        </label>
        <div className="field">
          <span>绑定工作区目录</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <input value={directory} onChange={e => setDirectory(e.target.value)} style={{ flex: 1 }} />
            <button className="button small" type="button" onClick={() => void pickFolder()} disabled={choosing || busy}>
              <FolderOpen size={14} />{choosing ? '选择中…' : '浏览'}
            </button>
          </div>
        </div>
        <label className="field full">
          <span>任务目标与交付要求</span>
          <textarea name="text" rows={4} required placeholder="清楚描述希望后台独立推进的目标、上下文与验收标准…" />
        </label>
        <label className="field full">
          <span>边界约束（可选）</span>
          <textarea name="constraints" rows={2} placeholder="例如：不要改动数据库结构；完成后运行类型检查…" />
        </label>
      </div>

      {transferred.length > 0 && (
        <div className="desk-transfer-strip" aria-label="转交的附件">
          <span>随单转交附件：</span>
          {transferred.map(file => (
            <button key={file.id} type="button" className="desk-chip-btn"
              onClick={() => setTransferred(fs => fs.filter(f => f.id !== file.id))}>
              <Files size={12} /> {file.name} <X size={11} />
            </button>
          ))}
        </div>
      )}

      {error && <p className="error-text" role="alert">{error}</p>}

      <div className="actions">
        <button className="button primary desk-wax-cta" type="submit" disabled={busy}>
          <Sparkles size={14} /> {busy ? '正在立项派发…' : '签发实验蓝图单'}
        </button>
        <button className="button" type="button" onClick={onClose}>放回书案</button>
      </div>
    </form>
  );
}

/* ============================================================
   BESPOKE ARCHIVAL FOLIO DRAWER SYSTEM (EVERY SUB-PAGE!)
   ============================================================ */
export function DeskArchivalSheets({
  host, shell, sound, theme, onToggleTheme, onOpenWorkInStage,
}: {
  host: FrontendHost;
  shell: DeskShell;
  sound: DeskSoundEngine;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenWorkInStage?: (id: string) => void;
}) {
  const state = shell.state;
  const overlay = shell.overlay;
  const [busy, setBusy] = useState(false);
  const [entityError, setEntityError] = useState('');
  const [confirmRemoveEntity, setConfirmRemoveEntity] = useState(false);
  const [artifactSerif, setArtifactSerif] = useState(true);
  const [copiedArtifact, setCopiedArtifact] = useState(false);

  const close = () => {
    if (busy) return;
    setConfirmRemoveEntity(false);
    sound.paperDrop();
    shell.setOverlay(null);
  };

  useEffect(() => {
    setConfirmRemoveEntity(false);
    setEntityError('');
  }, [overlay]);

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
  const desktop = host.platform === 'desktop';
  const ctx = shell.contextTelemetry.metrics;
  const ctxModel = shell.contextTelemetry.context?.model
    || state.models.find(m => m.id === (shell.activeRun?.modelId || state.settings.mainModelId))?.label
    || '未指定模型';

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
      setConfirmRemoveEntity(false);
      shell.setOverlay(null);
      if (shell.hasPendingRuns && entity && (action === 'entity.switch' || action === 'entity.create')) {
        shell.notify(`已暂停 ${entity.name}，切换至 ${res.name}`, 'success', res.id);
      } else if (action === 'entity.remove') {
        shell.notify('已移除该个体档案。', 'success');
      } else if (res?.name) {
        shell.notify(`已更新个体「${res.name}」。`, 'success', res.id);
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
      sound.waxStamp();
      shell.notify('已切换当前书案工作区。', 'success');
    } catch (err) {
      shell.notify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function copyArtifact() {
    if (!shell.artifact) return;
    try {
      await navigator.clipboard.writeText(shell.artifact.content);
      setCopiedArtifact(true);
      sound.waxStamp();
      setTimeout(() => setCopiedArtifact(false), 1800);
    } catch {
      shell.notify('无法访问剪贴板，请手动选中复制。', 'error');
    }
  }

  const spineItems: { id: Exclude<OverlayKind, null>; label: string; icon: ReactNode; badge?: number }[] = [
    { id: 'context', label: '上下文透视', icon: <Layers3 size={15} /> },
    ...(desktop ? [{ id: 'work' as const, label: '后台工坊', icon: <History size={15} />, badge: shell.works.filter(w => isActive(w)).length || undefined }] : []),
    { id: 'plugins', label: '插件活页册', icon: <Puzzle size={15} /> },
    { id: 'settings', label: '总控设置', icon: <Settings size={15} /> },
    { id: 'entities', label: '个体篆刻室', icon: <Users size={15} /> },
    ...(desktop ? [{ id: 'projects' as const, label: '项目卷宗匣', icon: <FolderOpen size={15} /> }] : []),
    { id: 'notifications', label: '通知信笺', icon: <Bell size={15} />, badge: state.notifications.length || undefined },
  ];

  const meta = overlay ? SHEET_META[overlay] : null;
  const activeWorksCount = shell.works.filter(w => isActive(w)).length;
  const doneWorksCount = shell.works.filter(w => w.status === 'done').length;
  const enabledPluginsCount = state.plugins.filter(p => p.enabled && p.available).length;
  const remainPct = Math.max(0, Number((100 - ctx.pct).toFixed(1)));

  return (
    <>
      {overlay && meta && (
        <div
          className="desk-sheet-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={meta.title}
          onClick={e => { if (e.target === e.currentTarget) close(); }}
        >
          <section className={`desk-sheet is-page-${overlay}`}>
            {/* LEFT LEATHER/LINEN BINDER SPINE NAVIGATION */}
            <aside className="desk-sheet-spine" aria-label="书案典藏分卷目录">
              <div className="desk-spine-brand">
                <EntitySeal name={entity?.name || '灵'} color={entity?.color} size="sm" />
                <div>
                  <strong>{entity?.name || '主交流'}</strong>
                  <small>STUDIO ARCHIVE</small>
                </div>
              </div>

              <nav className="desk-spine-nav">
                {spineItems.map(item => {
                  const isCurr = overlay === item.id
                    || (item.id === 'entities' && (overlay === 'entity-create' || overlay === 'entity-rename'))
                    || (item.id === 'work' && overlay === 'new-work');
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={`desk-spine-btn${isCurr ? ' is-active' : ''}`}
                      onClick={() => { sound.folioUnfurl(); shell.setOverlay(item.id); }}
                    >
                      {item.icon}
                      <span>{item.label}</span>
                      {item.badge ? <em className="desk-spine-badge">{item.badge}</em> : null}
                    </button>
                  );
                })}
              </nav>

              <div className="desk-spine-foot">
                <button
                  type="button"
                  className="desk-safe-plate"
                  onClick={() => void host.useDefaultFrontend()}
                  title="随时无损切换回官方内置界面"
                >
                  <ShieldAlert size={13} />
                  <span>恢复官方默认界面</span>
                </button>
              </div>
            </aside>

            {/* MAIN FOLIO SHEET CONTENT */}
            <div className="desk-sheet-main">
              <header className="desk-sheet-head">
                <div className="desk-sheet-heading">
                  <span className="desk-sheet-kicker">{meta.kicker}</span>
                  <h2>{meta.title}</h2>
                  <p>{meta.desc}</p>
                </div>
                <button type="button" className="icon-button pack-overlay-close desk-sheet-close" aria-label="关闭面板" onClick={close}>
                  <X size={18} />
                </button>
              </header>

              <div className="desk-sheet-body" key={overlay}>
                {/* 1. CONTEXT OBSERVATORY */}
                {overlay === 'context' && (() => {
                  const r = 32;
                  const circ = 2 * Math.PI * r;
                  const sysLen = (ctx.sysPct / 100) * circ;
                  const toolLen = (ctx.toolPct / 100) * circ;
                  const histLen = (ctx.histPct / 100) * circ;
                  return (
                    <div className="desk-page-wrap">
                      <section className="desk-hero-deck is-context">
                        <div className="desk-context-observatory">
                          <div className="desk-radial-wrap" aria-hidden="true">
                            <svg viewBox="0 0 84 84" className="desk-radial-svg">
                              <circle cx="42" cy="42" r={r} fill="none" stroke="var(--raised)" strokeWidth="7" />
                              <circle cx="42" cy="42" r={r} fill="none" stroke="var(--accent)" strokeWidth="7"
                                strokeDasharray={`${sysLen} ${circ}`} strokeDashoffset={0} transform="rotate(-90 42 42)" />
                              <circle cx="42" cy="42" r={r} fill="none" stroke="var(--brass-b)" strokeWidth="7"
                                strokeDasharray={`${toolLen} ${circ}`} strokeDashoffset={-sysLen} transform="rotate(-90 42 42)" />
                              <circle cx="42" cy="42" r={r} fill="none" stroke="color-mix(in srgb, var(--text) 62%, transparent)" strokeWidth="7"
                                strokeDasharray={`${histLen} ${circ}`} strokeDashoffset={-(sysLen + toolLen)} transform="rotate(-90 42 42)" />
                            </svg>
                            <span className="desk-radial-val">{ctx.pct}%</span>
                          </div>
                          <div className="desk-observatory-info">
                            <div className="desk-hero-top">
                              <div>
                                <span className="desk-hero-label">ACTIVE CONTEXT OBSERVATORY</span>
                                <strong>{ctx.input ? ctx.input.toLocaleString('zh-CN') : '—'} <em>/ {ctx.win ? ctx.win.toLocaleString('zh-CN') : '未设定'} tok</em></strong>
                              </div>
                              <div className="desk-hero-chips">
                                <span className="desk-hero-pill">{ctxModel}</span>
                                <span className="desk-hero-pill is-accent">余量 {remainPct}%</span>
                              </div>
                            </div>
                            <div className="desk-spectrum-legend">
                              <span><b style={{ background: 'var(--accent)' }} />系统与身份 {ctx.sysPct}%</span>
                              <span><b style={{ background: 'var(--brass-b)' }} />工具契约 {ctx.toolPct}%</span>
                              <span><b style={{ background: 'color-mix(in srgb, var(--text) 62%, transparent)' }} />对话历史 {ctx.histPct}%</span>
                              <span><b style={{ background: 'var(--border-strong)' }} />预留窗口 {remainPct}%</span>
                            </div>
                          </div>
                        </div>
                      </section>
                      <ContextPanel {...panelProps} />
                    </div>
                  );
                })()}

                {/* 2. BLUEPRINT WORK STUDIO */}
                {overlay === 'work' && (
                  <div className="desk-page-wrap">
                    <section className="desk-hero-deck is-work">
                      <div className="desk-hero-stats">
                        <div><span>进行中</span><strong>{activeWorksCount}</strong></div>
                        <div><span>待裁决</span><strong style={{ color: shell.pendingRuns.length ? 'var(--danger)' : undefined }}>{shell.pendingRuns.length}</strong></div>
                        <div><span>已完成</span><strong>{doneWorksCount}</strong></div>
                        <div><span>工作区</span><strong className="truncate" style={{ maxWidth: 180, fontSize: 14 }}>{shortPath(workspace)}</strong></div>
                      </div>
                      <button type="button" className="button primary small" onClick={() => { sound.folioUnfurl(); shell.openNewWork([]); }}>
                        <Plus size={14} /> 起草新实验单
                      </button>
                    </section>
                    <WorkPanel
                      {...panelProps}
                      onOpenWork={id => {
                        sound.brassTick();
                        shell.setWorkId(id);
                        onOpenWorkInStage?.(id);
                      }}
                      onNewWork={() => shell.openNewWork([])}
                      onRemovingWork={shell.removingWork}
                      onRemovedWork={shell.removedWork}
                      onSettings={() => shell.setOverlay('settings')}
                    />
                  </div>
                )}

                {/* 3. NEW WORK BLUEPRINT */}
                {overlay === 'new-work' && (
                  <DeskNewWorkBlueprint
                    shell={shell}
                    host={host}
                    attachments={shell.newWorkAttachments}
                    sound={sound}
                    onClose={close}
                    onCreated={id => {
                      shell.setWorkId(id);
                      shell.setOverlay(null);
                      onOpenWorkInStage?.(id);
                    }}
                  />
                )}

                {/* 4. PLUGINS & MEMORY CABINET */}
                {overlay === 'plugins' && (
                  <div className="desk-page-wrap">
                    <section className="desk-hero-deck is-plugins">
                      <div className="desk-hero-stats">
                        <div><span>已启用插件</span><strong>{enabledPluginsCount}/{state.plugins.length}</strong></div>
                        <div><span>记忆卡片</span><strong>{shell.liveMemory.records.length}</strong></div>
                        <div><span>待跟进安排</span><strong>{shell.liveFollowup.records.length}</strong></div>
                      </div>
                      {shell.liveFollowup.plugin && (
                        <button type="button" className="button small" onClick={() => { sound.flapClick(); void shell.liveFollowup.cycleWakePolicy(); }}>
                          主动唤醒：{{ off: '静默关闭', notify: '仅通知', run: '允许执行' }[shell.liveFollowup.plugin.wakePolicy]}
                        </button>
                      )}
                    </section>
                    <PluginsPanel key={state.epoch} {...settingsProps} />
                  </div>
                )}

                {/* 5. MASTER SETTINGS LEDGER */}
                {overlay === 'settings' && (
                  <div className="desk-page-wrap">
                    <section className="desk-hero-deck is-settings">
                      <div className="desk-hero-stats">
                        <div><span>服务商</span><strong>{state.providers.length}</strong></div>
                        <div><span>可用模型</span><strong>{state.models.length}</strong></div>
                        <div><span>审批策略</span><strong style={{ fontSize: 15 }}>{state.settings.mode === 'allow' ? '自动放行' : '逐项确认'}</strong></div>
                        <div><span>常用项目</span><strong>{state.projects.length}</strong></div>
                      </div>
                    </section>
                    <SettingsPanel {...settingsProps} open={true} />
                  </div>
                )}

                {/* 6. ENTITY SEAL CARVING STUDIO */}
                {overlay === 'entities' && entity && (
                  <div className="desk-seal-studio">
                    {shell.hasPendingRuns && (
                      <div className="desk-studio-banner">
                        <AlertTriangle size={15} />
                        <span>切换个体时会自动暂停「{entity.name}」当前正在进行的运行任务。</span>
                      </div>
                    )}

                    <div className="desk-seal-grid">
                      {state.entities?.map(item => {
                        const active = item.id === entity.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={`desk-nameplate${active ? ' is-active' : ''}`}
                            disabled={busy}
                            aria-current={active ? 'true' : undefined}
                            onClick={() => {
                              sound.waxStamp();
                              if (active) close();
                              else void manageEntity('entity.switch', { id: item.id });
                            }}
                          >
                            <EntitySeal name={item.name} color={item.color} size="md" engraved={active} />
                            <div className="desk-nameplate-meta">
                              <strong className="truncate">{item.name}</strong>
                              <span>相伴第 {formatDaysSince(item.createdAt)} 日</span>
                            </div>
                            {active ? <span className="desk-active-ribbon"><Check size={12} /> 当值</span> : <ChevronRight size={15} />}
                          </button>
                        );
                      })}

                      <button
                        type="button"
                        className="desk-nameplate is-create"
                        disabled={busy}
                        onClick={() => { sound.folioUnfurl(); shell.setOverlay('entity-create'); }}
                      >
                        <span className="desk-create-plus"><Plus size={18} /></span>
                        <div className="desk-nameplate-meta">
                          <strong>篆刻新伙伴</strong>
                          <span>建立全新独立记忆与书案</span>
                        </div>
                      </button>
                    </div>

                    {entityError && <p className="error-text" role="alert">{entityError}</p>}

                    <div className="desk-studio-actions">
                      <button type="button" className="button" disabled={busy}
                        onClick={() => { sound.folioUnfurl(); shell.setOverlay('entity-rename'); }}>
                        <Pencil size={14} /> 修订「{entity.name}」的名号与印色
                      </button>

                      {!confirmRemoveEntity ? (
                        <button type="button" className="button danger" disabled={busy}
                          onClick={() => setConfirmRemoveEntity(true)}>
                          <Trash2 size={14} /> 移除当前个体
                        </button>
                      ) : (
                        <div className="desk-confirm-strip">
                          <span>将永久清除「{entity.name}」的对话、记忆、工作与提醒（不影响共享模型配置）：</span>
                          <button type="button" className="button small danger" disabled={busy}
                            onClick={() => void manageEntity('entity.remove', { id: entity.id, confirmed: true })}>
                            确认永久删除
                          </button>
                          <button type="button" className="button small" disabled={busy}
                            onClick={() => setConfirmRemoveEntity(false)}>
                            取消
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {overlay === 'entity-create' && (
                  <DeskSealCarverForm
                    submitLabel="落印启用新书案"
                    sound={sound}
                    onCancel={() => shell.setOverlay('entities')}
                    onSubmit={input => manageEntity('entity.create', input)}
                  />
                )}

                {overlay === 'entity-rename' && entity && (
                  <DeskSealCarverForm
                    initial={entity}
                    submitLabel="保存印章修订"
                    sound={sound}
                    onCancel={() => shell.setOverlay('entities')}
                    onSubmit={input => manageEntity('entity.rename', { ...input, id: entity.id })}
                  />
                )}

                {/* 7. PORTFOLIO PROJECTS ARCHIVE */}
                {overlay === 'projects' && (
                  <div className="desk-projects-studio">
                    <div className="desk-portfolio-list">
                      {state.projects.map(item => {
                        const isCurr = item.workspace === workspace;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            className={`desk-portfolio-folder${isCurr ? ' is-current' : ''}`}
                            disabled={isCurr || busy || !shell.isMainIdle}
                            onClick={() => void applyProject('project.select', { id: item.id })}
                          >
                            <FolderOpen size={18} />
                            <div className="desk-portfolio-meta">
                              <strong>{item.name}</strong>
                              <code>{item.workspace}</code>
                            </div>
                            {isCurr ? <span className="desk-active-ribbon"><Check size={12} /> 当前绑定</span> : <ChevronRight size={15} />}
                          </button>
                        );
                      })}
                      {!state.projects.length && (
                        <div className="desk-portfolio-folder is-current">
                          <FolderOpen size={18} />
                          <div className="desk-portfolio-meta">
                            <strong>当前工作区</strong>
                            <code>{workspace}</code>
                          </div>
                        </div>
                      )}
                    </div>

                    {!shell.isMainIdle && (
                      <p className="muted" style={{ fontSize: 12.5 }}>主交流正在运行或等待审批中，请待空闲后再切换工作区。</p>
                    )}

                    <div className="actions">
                      <button
                        type="button"
                        className="button primary"
                        disabled={busy || !shell.isMainIdle}
                        onClick={() => void (async () => {
                          setBusy(true);
                          try {
                            const res = await host.channel.call<{ path: string | null }>('desktop.folder.pick', { initial: workspace });
                            if (res.path) await applyProject('settings.save', { workspace: res.path });
                          } catch (err) {
                            shell.notify(err instanceof Error ? err.message : String(err), 'error');
                          } finally { setBusy(false); }
                        })()}
                      >
                        <FolderOpen size={15} /> 选择本地文件夹作为新卷宗
                      </button>
                      <button type="button" className="button" onClick={() => shell.setOverlay('settings')}>
                        <Settings size={15} /> 在总控设置中管理列表
                      </button>
                    </div>
                  </div>
                )}

                {/* 8. MANUSCRIPT ARTIFACT VIEWER */}
                {overlay === 'artifact' && shell.artifact && (
                  <section className={`desk-manuscript${artifactSerif ? ' is-serif' : ' is-mono'}`}>
                    <header className="desk-manuscript-bar">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                        {shell.artifact.kind === 'code' ? <Code2 size={16} /> : <BookOpen size={16} />}
                        <strong className="truncate">{shell.artifact.title}</strong>
                        {shell.artifact.language && <span className="pill">{shell.artifact.language}</span>}
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {shell.artifact.kind !== 'code' && (
                          <button type="button" className="button small" onClick={() => { sound.brassTick(); setArtifactSerif(v => !v); }}>
                            {artifactSerif ? '切为等宽' : '切为手稿衬线'}
                          </button>
                        )}
                        <button type="button" className="button small primary" onClick={() => void copyArtifact()}>
                          {copiedArtifact ? <><Check size={13} /> 已抄录</> : <><Copy size={13} /> 抄录正文</>}
                        </button>
                      </div>
                    </header>
                    <div className="desk-manuscript-paper">
                      {shell.artifact.kind === 'code' ? (
                        <pre><code>{shell.artifact.content}</code></pre>
                      ) : (
                        <Markdown text={shell.artifact.content} />
                      )}
                    </div>
                  </section>
                )}

                {/* 9. CORRESPONDENCE NOTIFICATIONS */}
                {overlay === 'notifications' && (
                  <div className="desk-letters-wrap">
                    {state.notifications.length ? (
                      <>
                        <div className="desk-letter-list">
                          {state.notifications.map((item, idx) => (
                            <article key={item.id} className="desk-letter-slip" style={{ '--row-idx': idx } as CSSProperties}>
                              <span className="desk-letter-wax" aria-hidden="true" />
                              <div className="desk-letter-content">
                                <p>{item.text}</p>
                                <time dateTime={new Date(item.at).toISOString()}>
                                  {new Date(item.at).toLocaleString('zh-CN')}
                                </time>
                              </div>
                            </article>
                          ))}
                        </div>
                        <div className="actions">
                          <button type="button" className="button primary" onClick={() => {
                            sound.waxStamp();
                            void host.channel.call('notifications.clear').then(() => shell.reload()).then(close)
                              .catch(err => shell.notify(String(err), 'error'));
                          }}>
                            <MailCheck size={15} /> 全部阅毕归档
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="desk-letters-empty">
                        <MailCheck size={28} />
                        <p>信笺匣空空如也，目前没有未读的主动提醒或系统来信。</p>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <footer className="desk-sheet-foot">
                <span>
                  <ShieldAlert size={13} />
                  无限空间书案 · 直连本地核心服务
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button type="button" className="desk-foot-lamp-btn" onClick={() => { sound.flapClick(); onToggleTheme(); }}
                    title="切换昼光书案 / 深夜台灯">
                    {theme === 'dark' ? <><Sun size={12} /> 昼光书案</> : <><Moon size={12} /> 深夜台灯</>}
                  </button>
                  <kbd className="desk-kbd-hint">ESC 返回书案</kbd>
                  <button type="button" className="button small desk-foot-safe-btn" onClick={() => void host.useDefaultFrontend()}>
                    恢复官方默认界面
                  </button>
                </div>
              </footer>
            </div>
          </section>
        </div>
      )}

      {shell.error && (
        <div className="desk-error-ribbon" role="alert">
          <span>{shell.error}</span>
          <button type="button" className="button small" onClick={() => void shell.reload()}>重连</button>
        </div>
      )}

      {shell.notice && (
        <div
          className="desk-toast"
          role={shell.notice.kind === 'error' ? 'alert' : 'status'}
          data-kind={shell.notice.kind}
        >
          {shell.notice.kind === 'error' ? <CircleHelp size={16} /> : <Check size={16} />}
          <span>{shell.notice.message}</span>
          <button type="button" className="icon-button" aria-label="关闭提示" onClick={shell.dismissNotice}>
            <X size={14} />
          </button>
        </div>
      )}
    </>
  );
}
