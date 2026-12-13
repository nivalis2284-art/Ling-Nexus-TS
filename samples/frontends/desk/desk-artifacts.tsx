import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import {
  Bell, Bookmark, ChevronLeft, ChevronRight, Clock3, Compass,
  Feather, FolderOpen, History, Layers3, Maximize2, Minimize2, Pause, Pin, Play,
  Plus, Puzzle, Search, Settings, ShieldCheck, Sparkles, Trash2, Users, X,
} from 'lucide-react';
import type { EntityProfile, RunView, Snapshot } from '../../../src/core/types.js';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { Conversation } from '../../../src/frontend/conversation/index.js';
import { ModelSelector } from '../../../src/frontend/conversation/QuickModel.js';
import { PendingCard } from '../../../src/frontend/conversation/Timeline.js';
import { isActive, statusLabels } from '../../../src/frontend/conversation/shared.js';
import type { PluginRecordRow, useNexusShell } from '../shared/runtime.js';
import { formatDaysSince, shortPath } from '../shared/runtime.js';
import type { DeskLayout, DeskSoundEngine } from './desk-utils.js';

export type DeskShell = ReturnType<typeof useNexusShell>;

const MEMORY_CATEGORIES = ['所有者偏好', '长期事实', '项目背景', '重要约定'] as const;

export function EntitySeal({
  name, color, size = 'md', engraved = false,
}: {
  name: string; color?: string; size?: 'xs' | 'sm' | 'md' | 'lg'; engraved?: boolean;
}) {
  const glyph = [...(name || '灵').trim()][0] || '灵';
  return (
    <span
      className={`desk-seal is-${size}${engraved ? ' is-engraved' : ''}`}
      style={{ '--seal-color': color || '#1f5c4a' } as CSSProperties}
      aria-hidden="true"
    >
      <span>{glyph}</span>
    </span>
  );
}

/* ============================================================
   1. BRASS PAPERWEIGHT & ENTITY SEAL
   ============================================================ */
export function BrassPaperweight({
  host, state, shell, entity, pos, zIndex, dragging, sound,
  onStartDrag,
}: {
  host: FrontendHost;
  state: Snapshot;
  shell: DeskShell;
  entity?: EntityProfile;
  pos: { x: number; y: number };
  zIndex: number;
  dragging: boolean;
  sound: DeskSoundEngine;
  onStartDrag: (e: ReactPointerEvent<HTMLElement>) => void;
}) {
  const entityName = entity?.name ?? '主交流';
  const desktop = host.platform === 'desktop';
  const project = state.projects.find(p => p.workspace === state.settings.workspace);
  const ctx = shell.contextTelemetry.metrics;
  const activeRun = shell.activeRun;
  const running = Boolean(activeRun && isActive(activeRun));

  return (
    <section
      className={`desk-artifact desk-paperweight desk-mob-chat${dragging ? ' is-dragging' : ''}`}
      data-desk-id="entity"
      style={{ left: pos.x, top: pos.y, zIndex, '--enter-delay': '40ms' } as CSSProperties}
    >
      <div className="desk-pw-sheen" aria-hidden="true" />
      <div className="desk-pw-head desk-drag" onPointerDown={onStartDrag}>
        <div className="desk-pw-brand">
          <EntitySeal name={entityName} color={entity?.color} size="md" />
          <div className="desk-pw-titles">
            <span className="desk-pw-title truncate">{entityName}的书案</span>
            <span className="desk-pw-sub">
              <i className={`desk-live-dot${running ? ' is-busy' : shell.pendingRuns.length ? ' is-warn' : ''}`} />
              {shell.pendingRuns.length ? '待主理人裁决' : running ? '执笔推演中' : `相伴第 ${formatDaysSince(entity?.createdAt)} 日`}
            </span>
          </div>
        </div>
        <span className="desk-day-plate">D.{String(formatDaysSince(entity?.createdAt)).padStart(2, '0')}</span>
      </div>

      {/* 3-Segment Precision Vernier Context Caliper */}
      <button
        type="button"
        className="desk-vernier-btn"
        onClick={() => { sound.folioUnfurl(); shell.setOverlay('context'); }}
        title={`点击展开上下文透视台 · 系统 ${ctx.sysPct}% / 工具 ${ctx.toolPct}% / 历史 ${ctx.histPct}%`}
      >
        <span className="desk-vernier-meta">
          <span>上下文游标 · {ctx.input ? ctx.input.toLocaleString('zh-CN') : '预览'} tok</span>
          <strong>{ctx.win > 0 ? `${ctx.pct}%` : '透视 ↗'}</strong>
        </span>
        <span className="desk-vernier-glass">
          <i style={{ width: `${ctx.sysPct}%`, background: 'var(--accent)' }} />
          <i style={{ width: `${ctx.toolPct}%`, background: 'var(--brass-b)' }} />
          <i style={{ width: `${ctx.histPct}%`, background: 'color-mix(in srgb, var(--text) 56%, transparent)' }} />
          <span className="desk-vernier-needle" style={{ left: `${Math.min(98, Math.max(2, ctx.pct))}%` }} />
        </span>
        <span className="desk-vernier-legend">
          <span><b style={{ background: 'var(--accent)' }} />系统 {ctx.sysPct}%</span>
          <span><b style={{ background: 'var(--brass-b)' }} />工具 {ctx.toolPct}%</span>
          <span><b style={{ background: 'color-mix(in srgb, var(--text) 56%, transparent)' }} />历史 {ctx.histPct}%</span>
        </span>
      </button>

      {/* Chinese Seal Entity Strip */}
      <div className="desk-pw-entities">
        {state.entities?.slice(0, 4).map(item => (
          <button
            key={item.id}
            type="button"
            className={`desk-chip-btn desk-entity-chip${item.id === entity?.id ? ' is-active' : ''}`}
            onClick={() => { sound.waxStamp(); void shell.switchEntity(item.id); }}
          >
            <span className="desk-chip-dot" style={{ background: item.color || 'var(--accent)' }} />
            <span className="truncate">{item.name}</span>
          </button>
        ))}
        <button
          type="button"
          className="desk-chip-btn"
          title="个体篆刻室：管理与新建个体"
          onClick={() => { sound.folioUnfurl(); shell.setOverlay('entities'); }}
        >
          <Users size={11} /> 篆刻
        </button>
      </div>

      {/* Model + Workspace Project Tag */}
      <div className="desk-pw-tools">
        <ModelSelector
          channel={host.channel}
          state={state}
          notify={shell.notify}
          reload={shell.reload}
          run={shell.activeRun}
          onSettings={() => { sound.folioUnfurl(); shell.setOverlay('settings'); }}
        />
        {desktop && (
          <button
            type="button"
            className="desk-chip-btn truncate"
            style={{ maxWidth: 118 }}
            title={`当前工作区：${state.settings.workspace}`}
            onClick={() => { sound.folioUnfurl(); shell.setOverlay('projects'); }}
          >
            <FolderOpen size={11} /> {project?.name || shortPath(state.settings.workspace)}
          </button>
        )}
      </div>
    </section>
  );
}

/* ============================================================
   2. LUHMANN ZETTELKASTEN MEMORY CARD BOX
   ============================================================ */
export function LuhmannTray({
  host, shell, pos, zIndex, dragging, sound, onStartDrag,
}: {
  host: FrontendHost;
  shell: DeskShell;
  pos: { x: number; y: number };
  zIndex: number;
  dragging: boolean;
  sound: DeskSoundEngine;
  onStartDrag: (e: ReactPointerEvent<HTMLElement>) => void;
}) {
  const [tab, setTab] = useState<'all' | 'pinned' | 'search'>('all');
  const [query, setQuery] = useState('');
  const [quickNote, setQuickNote] = useState('');
  const [category, setCategory] = useState<string>(MEMORY_CATEGORIES[0]);
  const [adding, setAdding] = useState(false);
  const [justAdded, setJustAdded] = useState(false);
  const [inspected, setInspected] = useState<{
    row: PluginRecordRow;
    fullText: string;
    form?: { note: string; category: string; pinned: boolean } | null;
    loading: boolean;
  } | null>(null);

  const plugin = shell.liveMemory.plugin;
  const page = plugin?.manifest.pages?.find(pg => pg.records);

  const visibleList = useMemo(() => {
    let list = shell.liveMemory.records;
    if (tab === 'pinned') list = list.filter(r => r.pinned);
    if (tab === 'search' && query.trim()) {
      const q = query.trim().toLowerCase();
      list = list.filter(r =>
        (r.excerpt || '').toLowerCase().includes(q)
        || (r.label || '').toLowerCase().includes(q)
        || (r.title || '').toLowerCase().includes(q),
      );
    }
    return list;
  }, [shell.liveMemory.records, tab, query]);

  async function inspectCard(row: PluginRecordRow) {
    sound.paperLift();
    setInspected({ row, fullText: row.excerpt, loading: true });
    if (!plugin || !page) return;
    try {
      const res = await host.channel.call<{ text: string; form?: { note: string; category: string; pinned: boolean } | null }>(
        'plugin.records',
        { id: plugin.manifest.id, pageId: page.id, action: 'read', args: { id: row.id, cursor: 0 } },
      );
      setInspected(curr => (curr?.row.id === row.id ? {
        row, fullText: res?.text || row.excerpt, form: res?.form ?? null, loading: false,
      } : curr));
    } catch {
      setInspected(curr => (curr?.row.id === row.id ? { ...curr, loading: false } : curr));
    }
  }

  async function togglePinInspected() {
    if (!inspected || !inspected.form || !plugin || !page) return;
    const nextPinned = !inspected.form.pinned;
    sound.waxStamp();
    try {
      await host.channel.call('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'update',
        args: { id: inspected.row.id, note: inspected.form.note, category: inspected.form.category, pinned: nextPinned },
      });
      await shell.liveMemory.refresh();
      setInspected(curr => curr ? {
        ...curr,
        row: { ...curr.row, pinned: nextPinned },
        form: curr.form ? { ...curr.form, pinned: nextPinned } : null,
      } : null);
      shell.notify(nextPinned ? '已将该卡片置顶。' : '已取消置顶。', 'success');
    } catch (err) {
      shell.notify(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function deleteInspected() {
    if (!inspected || !plugin || !page) return;
    sound.paperDrop();
    try {
      await host.channel.call('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'remove',
        args: { id: inspected.row.id },
      });
      setInspected(null);
      await shell.liveMemory.refresh();
      shell.notify('已移出该张记忆卡片。', 'success');
    } catch (err) {
      shell.notify(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  async function handleQuickAdd(e: React.FormEvent) {
    e.preventDefault();
    if (!quickNote.trim() || adding) return;
    setAdding(true);
    sound.waxStamp();
    const ok = await shell.liveMemory.quickAdd(quickNote, category, true);
    setAdding(false);
    if (ok) {
      setQuickNote('');
      setJustAdded(true);
      setTimeout(() => setJustAdded(false), 750);
    }
  }

  return (
    <section
      className={`desk-artifact desk-luhmann desk-mob-mem${dragging ? ' is-dragging' : ''}${justAdded ? ' is-card-inserted' : ''}`}
      data-desk-id="memory"
      style={{ left: pos.x, top: pos.y, zIndex, '--enter-delay': '110ms' } as CSSProperties}
    >
      <div className="desk-luhmann-tabs desk-drag" onPointerDown={onStartDrag}>
        <button type="button" className={`desk-l-tab${tab === 'all' ? ' is-active' : ''}`}
          onClick={() => { sound.brassTick(); setInspected(null); setTab('all'); }}>
          近期 ({shell.liveMemory.records.length})
        </button>
        <button type="button" className={`desk-l-tab${tab === 'pinned' ? ' is-active' : ''}`}
          onClick={() => { sound.brassTick(); setInspected(null); setTab('pinned'); }}>
          置顶
        </button>
        <button type="button" className={`desk-l-tab${tab === 'search' ? ' is-active' : ''}`}
          aria-label="检索记忆卡"
          onClick={() => { sound.brassTick(); setInspected(null); setTab('search'); }}>
          <Search size={11} />
        </button>
        <button type="button" className="desk-l-tab" onClick={() => { sound.folioUnfurl(); shell.setOverlay('plugins'); }}>
          全部 ↗
        </button>
      </div>

      <div className="desk-luhmann-deck">
        <div className="desk-luhmann-head desk-drag" onPointerDown={onStartDrag}>
          <span>ZETTELKASTEN // 记忆卡盒</span>
          <span className={`desk-mem-status${shell.liveMemory.enabled ? ' is-live' : ''}`}>
            {shell.liveMemory.enabled ? 'LIVE' : '未启用'}
          </span>
        </div>
        <div className="desk-red-rule" />

        {inspected ? (
          <div className="desk-card-inspect">
            <div className="desk-card-inspect-top">
              <span className="desk-card-tag">
                {inspected.row.pinned && <Pin size={10} />}
                {inspected.row.label || inspected.row.kind}
              </span>
              <time>{new Date(inspected.row.at).toLocaleDateString('zh-CN')}</time>
            </div>
            <div className="desk-card-inspect-body">
              {inspected.loading ? '正在翻阅原稿…' : inspected.fullText}
            </div>
            <div className="desk-card-inspect-actions">
              <button type="button" className="desk-mini-btn" onClick={() => { sound.brassTick(); setInspected(null); }}>
                <ChevronLeft size={11} /> 返回目录
              </button>
              <div style={{ display: 'flex', gap: 4 }}>
                {inspected.form && (
                  <button type="button" className="desk-mini-btn" onClick={() => void togglePinInspected()}>
                    <Pin size={11} /> {inspected.form.pinned ? '取消置顶' : '置顶'}
                  </button>
                )}
                <button type="button" className="desk-mini-btn is-danger" onClick={() => void deleteInspected()} title="删除卡片">
                  <Trash2 size={11} />
                </button>
              </div>
            </div>
          </div>
        ) : (
          <>
            {tab === 'search' && (
              <div className="desk-mem-search">
                <Search size={12} />
                <input
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="按关键词筛选卡盒…"
                  autoFocus
                />
                {query && <button type="button" onClick={() => setQuery('')} aria-label="清除搜索"><X size={11} /></button>}
              </div>
            )}

            <div className="desk-ruled-body">
              {!shell.liveMemory.enabled ? (
                <p className="muted" style={{ padding: '4px 0' }}>
                  启用「记忆与成长」插件后，长期记忆卡片将按时间与置顶状态沉淀于此。
                </p>
              ) : visibleList.length ? (
                visibleList.slice(0, 4).map((row, idx) => (
                  <button
                    key={row.id}
                    type="button"
                    className="desk-mem-card-row"
                    style={{ '--row-idx': idx } as CSSProperties}
                    onClick={() => void inspectCard(row)}
                  >
                    <span className="desk-mem-card-k">
                      <span>{row.pinned ? '★ 置顶 · ' : ''}{row.label || (row.kind === 'turn' ? '对话纪要' : row.kind)}</span>
                      <ChevronRight size={11} />
                    </span>
                    <span className="desk-mem-card-text">
                      {row.excerpt.slice(0, 74)}{row.excerpt.length > 74 ? '…' : ''}
                    </span>
                  </button>
                ))
              ) : (
                <p className="muted" style={{ padding: '4px 0' }}>
                  {tab === 'search' ? '未检索到匹配卡片。' : '当前卡盒中暂无记录。'}
                </p>
              )}
            </div>

            {shell.liveMemory.enabled ? (
              <form className="desk-mem-quick-wrap" onSubmit={e => void handleQuickAdd(e)}>
                <div className="desk-mem-cats">
                  {MEMORY_CATEGORIES.map(c => (
                    <button
                      key={c}
                      type="button"
                      className={category === c ? 'is-active' : undefined}
                      onClick={() => { sound.brassTick(); setCategory(c); }}
                    >
                      {c.slice(0, 2)}
                    </button>
                  ))}
                </div>
                <div className="desk-mem-quick">
                  <input
                    value={quickNote}
                    onChange={e => setQuickNote(e.target.value)}
                    placeholder={`写一张「${category}」置顶卡…`}
                    disabled={adding}
                  />
                  <button type="submit" className="button small primary" disabled={adding || !quickNote.trim()}>
                    {adding ? '…' : '归卡'}
                  </button>
                </div>
              </form>
            ) : (
              <button type="button" className="button small" onClick={() => { sound.folioUnfurl(); shell.setOverlay('plugins'); }}>
                前往插件活页册安装
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

/* ============================================================
   3. MECHANICAL 3D SPLIT-FLAP FOLLOWUP CLOCK
   ============================================================ */
export function SplitFlapClock({
  host, shell, pos, zIndex, dragging, sound, onStartDrag,
}: {
  host: FrontendHost;
  shell: DeskShell;
  pos: { x: number; y: number };
  zIndex: number;
  dragging: boolean;
  sound: DeskSoundEngine;
  onStartDrag: (e: ReactPointerEvent<HTMLElement>) => void;
}) {
  const [planIdx, setPlanIdx] = useState(0);
  const [flipTick, setFlipTick] = useState(0);
  const [composing, setComposing] = useState(false);
  const [topic, setTopic] = useState('');
  const [delayMin, setDelayMin] = useState<number>(60);
  const [saving, setSaving] = useState(false);

  const records = shell.liveFollowup.records;
  const activeRecords = useMemo(() => {
    const pending = records.filter(r => (r.label ?? '').includes('待跟进') || (r.excerpt ?? '').includes('待跟进'));
    return pending.length ? pending : records;
  }, [records]);

  const current = activeRecords[planIdx % Math.max(1, activeRecords.length)];
  const dt = current?.at ? new Date(current.at) : null;
  const validDt = Boolean(dt && Number.isFinite(dt.valueOf()) && current.at > 0);
  const hh = validDt ? String(dt!.getHours()).padStart(2, '0') : '--';
  const mm = validDt ? String(dt!.getMinutes()).padStart(2, '0') : '--';
  const currentTopic = current?.title || current?.excerpt?.split('\n')[0] || (shell.liveFollowup.enabled ? '暂无待触发的定时挂念' : '未启用「定时跟进与提醒」');
  const currentDate = validDt ? dt!.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }) : '';

  const prevTimeRef = useRef(`${hh}:${mm}`);
  useEffect(() => {
    const key = `${hh}:${mm}`;
    if (prevTimeRef.current !== key) {
      prevTimeRef.current = key;
      setFlipTick(t => t + 1);
    }
  }, [hh, mm]);

  const plugin = shell.liveFollowup.plugin;
  const page = plugin?.manifest.pages?.find(pg => pg.records);
  const policy = plugin?.wakePolicy ?? 'off';
  const wakePolicyLabel = plugin ? { off: '静默关闭', notify: '仅通知', run: '主动唤醒' }[policy] : '未安装';

  function stepPlan(dir: number) {
    if (activeRecords.length <= 1) return;
    sound.flapClick();
    setPlanIdx(i => (i + dir + activeRecords.length) % activeRecords.length);
    setFlipTick(t => t + 1);
  }

  async function createFollowup(e: React.FormEvent) {
    e.preventDefault();
    if (!plugin || !page || !topic.trim() || saving) return;
    setSaving(true);
    sound.flapClick();
    try {
      const targetAt = delayMin === -1
        ? (() => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.getTime(); })()
        : Date.now() + delayMin * 60_000;
      await host.channel.call('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'create',
        args: { topic: topic.trim(), note: '', at: targetAt, intervalHours: 0, status: '待跟进' },
      });
      await shell.liveFollowup.refresh();
      setTopic('');
      setComposing(false);
      setPlanIdx(0);
      setFlipTick(t => t + 1);
      shell.notify('已拨定新的定时挂念。', 'success');
    } catch (err) {
      shell.notify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  }

  async function markCurrentDone() {
    if (!current || !plugin || !page) return;
    sound.waxStamp();
    try {
      await host.channel.call('plugin.records', {
        id: plugin.manifest.id, pageId: page.id, action: 'update',
        args: { id: current.id, status: '已完成' },
      });
      await shell.liveFollowup.refresh();
      setFlipTick(t => t + 1);
      shell.notify('已标记该项挂念为完成。', 'success');
    } catch (err) {
      shell.notify(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  return (
    <section
      className={`desk-artifact desk-flipclock desk-mob-mem${dragging ? ' is-dragging' : ''}`}
      data-desk-id="followup"
      style={{ left: pos.x, top: pos.y, zIndex, '--enter-delay': '180ms' } as CSSProperties}
    >
      <div className="desk-fc-top desk-drag" onPointerDown={onStartDrag}>
        <span><Clock3 size={10} style={{ marginRight: 4 }} />FOLLOWUP · 翻页挂念钟</span>
        <span className="desk-fc-led-wrap">
          <i className={`desk-fc-led is-${policy}`} />
          {activeRecords.length > 0 ? `${(planIdx % activeRecords.length) + 1}/${activeRecords.length}` : '0 项'}
        </span>
      </div>

      {composing ? (
        <form className="desk-fc-compose" onSubmit={e => void createFollowup(e)}>
          <input
            value={topic}
            onChange={e => setTopic(e.target.value)}
            placeholder="输入要挂念提醒的主题…"
            autoFocus
            disabled={saving}
          />
          <div className="desk-fc-presets">
            {([
              [30, '+30分'],
              [60, '+1小时'],
              [180, '+3小时'],
              [-1, '明早9点'],
            ] as const).map(([mins, lbl]) => (
              <button key={mins} type="button" className={delayMin === mins ? 'is-active' : undefined}
                onClick={() => { sound.brassTick(); setDelayMin(mins); }}>
                {lbl}
              </button>
            ))}
          </div>
          <div className="desk-fc-foot">
            <button type="button" className="desk-fc-btn" onClick={() => setComposing(false)}>返回时钟</button>
            <button type="submit" className="desk-fc-btn is-gold" disabled={saving || !topic.trim()}>
              {saving ? '拨定中…' : '拨定提醒'}
            </button>
          </div>
        </form>
      ) : (
        <>
          <div className="desk-fc-digits desk-drag" onPointerDown={onStartDrag}>
            <div key={`h-${flipTick}-${hh}`} className="desk-flap is-flipping">
              <span>{hh}</span>
              <i className="desk-flap-hinge" />
            </div>
            <span className="desk-fc-colon">:</span>
            <div key={`m-${flipTick}-${mm}`} className="desk-flap is-flipping">
              <span>{mm}</span>
              <i className="desk-flap-hinge" />
            </div>
          </div>

          <div className="desk-fc-topic-row">
            {activeRecords.length > 1 && (
              <button type="button" className="desk-fc-step" aria-label="上一项挂念" onClick={() => stepPlan(-1)}>
                <ChevronLeft size={13} />
              </button>
            )}
            <div className="desk-fc-topic-meta">
              <strong className="truncate">{currentTopic}</strong>
              {currentDate && <small>{currentDate} · {current?.label || '待跟进'}</small>}
            </div>
            {activeRecords.length > 1 && (
              <button type="button" className="desk-fc-step" aria-label="下一项挂念" onClick={() => stepPlan(1)}>
                <ChevronRight size={13} />
              </button>
            )}
          </div>

          <div className="desk-fc-foot">
            <div style={{ display: 'flex', gap: 5 }}>
              {shell.liveFollowup.enabled && (
                <button type="button" className="desk-fc-btn is-gold" onClick={() => { sound.flapClick(); setComposing(true); }}>
                  + 安排
                </button>
              )}
              {current && shell.liveFollowup.enabled && (current.label ?? '待跟进').includes('待跟进') && (
                <button type="button" className="desk-fc-btn" title="标记此项已完成" onClick={() => void markCurrentDone()}>
                  完成
                </button>
              )}
              <button type="button" className="desk-fc-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('plugins'); }}>
                全部
              </button>
            </div>
            {plugin && (
              <button
                type="button"
                className={`desk-fc-btn is-policy-${policy}`}
                title="点击切换定时跟进主动唤醒权限"
                onClick={() => { sound.flapClick(); void shell.liveFollowup.cycleWakePolicy(); }}
              >
                {wakePolicyLabel}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

/* ============================================================
   4. FIVE-RING BOUND COTTON FOLIO (CONVERSATION)
   ============================================================ */
export function CottonFolio({
  host, state, shell, entityName, pos, zIndex, dragging, expanded, density, compact, sound,
  onStartDrag, onToggleExpand, onToggleDensity, onSelectWork,
}: {
  host: FrontendHost;
  state: Snapshot;
  shell: DeskShell;
  entityName: string;
  pos: { x: number; y: number };
  zIndex: number;
  dragging: boolean;
  expanded: boolean;
  density: 'airy' | 'compact';
  compact: boolean;
  sound: DeskSoundEngine;
  onStartDrag: (e: ReactPointerEvent<HTMLElement>) => void;
  onToggleExpand: () => void;
  onToggleDensity: () => void;
  onSelectWork: (id: string) => void;
}) {
  const activeRun = shell.activeRun;
  const running = Boolean(activeRun && isActive(activeRun));
  const waiting = Boolean(activeRun?.pending);
  const desktop = host.platform === 'desktop';

  return (
    <section
      className={`desk-artifact desk-folio desk-mob-chat${expanded ? ' is-expanded' : ''}${dragging ? ' is-dragging' : ''} is-density-${density}`}
      data-desk-id="folio"
      style={{ left: pos.x, top: pos.y, zIndex, '--enter-delay': '70ms' } as CSSProperties}
    >
      {!expanded && <div className="desk-tack is-jade" />}

      {/* Physical leather-bound bookmark tabs protruding on the right edge */}
      {!compact && !expanded && (
        <div className="desk-folio-bookmarks" aria-label="活页本侧面书签">
          <button type="button" className="desk-bm is-jade" title="展开上下文透视台"
            onClick={() => { sound.folioUnfurl(); shell.setOverlay('context'); }}>
            <span>透视</span>
          </button>
          {desktop && (
            <button type="button" className="desk-bm is-brass" title="展开后台工坊"
              onClick={() => { sound.folioUnfurl(); shell.setOverlay('work'); }}>
              <span>工坊</span>
            </button>
          )}
          <button type="button" className="desk-bm is-ink" title="展开插件与记忆活页册"
            onClick={() => { sound.folioUnfurl(); shell.setOverlay('plugins'); }}>
            <span>插件</span>
          </button>
        </div>
      )}

      {/* Stitched Linen Spine with 5 Brass Rings */}
      <div className="desk-folio-spine desk-drag" onPointerDown={onStartDrag} aria-hidden="true">
        <span className="desk-ring-hole" />
        <span className="desk-ring-hole" />
        <span className="desk-ring-hole" />
        <span className="desk-ring-hole" />
        <span className="desk-ring-hole" />
      </div>

      <div className="desk-folio-main">
        <header className="desk-folio-head desk-drag" onPointerDown={onStartDrag}>
          <div className="desk-folio-title">
            <Feather size={15} className={`desk-nib-icon${running ? ' is-writing' : ''}`} />
            <span className="truncate">
              {shell.workId ? `工程实验稿 · ${activeRun?.title ?? ''}` : `${entityName} · 连续手稿`}
            </span>
            {activeRun && (
              <span className={`desk-folio-status${waiting ? ' is-warn' : running ? ' is-live' : ''}`}>
                <i />
                {statusLabels[activeRun.status]}
              </span>
            )}
          </div>

          <div className="desk-folio-tools">
            {shell.workId && (
              <button type="button" className="button small" onClick={() => { sound.brassTick(); shell.setWorkId(undefined); }}>
                回主交流
              </button>
            )}
            <button
              type="button"
              className="desk-folio-tool-btn"
              title={density === 'airy' ? '切换为紧凑排版' : '切换为舒朗稿纸排版'}
              onClick={() => { sound.brassTick(); onToggleDensity(); }}
            >
              {density === 'airy' ? '舒朗' : '紧凑'}
            </button>
            {!compact && (
              <button
                type="button"
                className="icon-button"
                aria-label={expanded ? '还原活页本大小' : '放大活页本专注阅读'}
                title={expanded ? '还原活页本 (Esc)' : '专注展开活页本'}
                onClick={() => { sound.folioUnfurl(); onToggleExpand(); }}
              >
                {expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
              </button>
            )}
          </div>
        </header>

        <div className="desk-folio-body">
          <Conversation
            channel={host.channel}
            state={state}
            notify={shell.notify}
            reload={shell.reload}
            workId={shell.workId}
            onArtifact={value => { sound.folioUnfurl(); shell.openArtifact(value); }}
            onOpenWork={id => { sound.brassTick(); shell.setWorkId(id); onSelectWork(id); }}
            onSettings={() => { sound.folioUnfurl(); shell.setOverlay('settings'); }}
            onNewWork={atts => { sound.folioUnfurl(); shell.openNewWork(atts); }}
          />
        </div>
      </div>
    </section>
  );
}

/* ============================================================
   5. BLUEPRINT WORK ORDER SHEET + SUBAGENT RECEIPT
   ============================================================ */
export function BlueprintWorkSheet({
  shell, entityName, focusedWork, subagents, pos, zIndex, dragging, sound,
  onStartDrag, onSelectWork,
}: {
  shell: DeskShell;
  entityName: string;
  focusedWork?: RunView;
  subagents: RunView[];
  pos: { x: number; y: number };
  zIndex: number;
  dragging: boolean;
  sound: DeskSoundEngine;
  onStartDrag: (e: ReactPointerEvent<HTMLElement>) => void;
  onSelectWork: (id: string) => void;
}) {
  const stepCounts = useMemo(() => {
    const steps = focusedWork?.work?.steps ?? [];
    const done = steps.filter(s => s.status === 'completed').length;
    return { total: steps.length, done, pct: steps.length ? Math.round((done / steps.length) * 100) : 0 };
  }, [focusedWork?.work?.steps]);

  const activeWork = Boolean(focusedWork && isActive(focusedWork));
  const canResume = Boolean(focusedWork && ['paused', 'cancelled', 'failed'].includes(focusedWork.status));

  return (
    <section
      className={`desk-artifact desk-work-sheet desk-mob-work${dragging ? ' is-dragging' : ''}`}
      data-desk-id="work"
      style={{ left: pos.x, top: pos.y, zIndex, '--enter-delay': '140ms' } as CSSProperties}
    >
      <div className="desk-tack is-jade" />
      <div className="desk-ws-head desk-drag" onPointerDown={onStartDrag}>
        <div className="desk-ws-title-group">
          <strong style={{ color: 'var(--accent)' }}>工程实验蓝图 · {shell.works.length} 项</strong>
          {stepCounts.total > 0 && (
            <span className="desk-ws-progress-pill">{stepCounts.done}/{stepCounts.total} 步</span>
          )}
        </div>
        <div style={{ display: 'flex', gap: 5 }}>
          <button type="button" className="button small primary" onClick={() => { sound.folioUnfurl(); shell.openNewWork([]); }}>
            <Plus size={13} />起草
          </button>
          <button type="button" className="button small" onClick={() => { sound.folioUnfurl(); shell.setOverlay('work'); }}>
            工坊
          </button>
        </div>
      </div>

      <div className="desk-ws-body">
        {shell.works.length > 0 && (
          <div className="desk-work-tabs">
            {shell.works.slice(0, 4).map(w => (
              <button
                key={w.id}
                type="button"
                className={`desk-chip-btn${focusedWork?.id === w.id ? ' is-active' : ''}`}
                onClick={() => { sound.brassTick(); onSelectWork(w.id); }}
              >
                <span className={`desk-work-dot is-${w.status}`} />
                <span className="truncate" style={{ maxWidth: 112 }}>{w.title}</span>
              </button>
            ))}
          </div>
        )}

        {focusedWork ? (
          <>
            <div className="desk-ws-brief">
              <div className="desk-ws-brief-top">
                <strong className="truncate">{focusedWork.title}</strong>
                <span className={`desk-status-stamp is-${focusedWork.status}`}>{statusLabels[focusedWork.status]}</span>
              </div>
              {(focusedWork.work?.goal || focusedWork.result) && (
                <p className="desk-ws-goal">{focusedWork.work?.goal || focusedWork.result}</p>
              )}
            </div>

            {stepCounts.total > 0 && (
              <div className="desk-ws-bar" aria-label={`步骤进度 ${stepCounts.pct}%`}>
                <span style={{ width: `${stepCounts.pct}%` }} />
              </div>
            )}

            {focusedWork.work?.steps.slice(0, 4).map((step, i) => (
              <div key={i} className={`desk-step-row is-${step.status}`}>
                <span className="desk-step-mark">
                  {step.status === 'completed' ? '✓' : step.status === 'in_progress' ? '◉' : step.status === 'blocked' ? '!' : '○'}
                </span>
                <span className="truncate" style={{ flex: 1 }}>{step.content}</span>
                {step.verification === 'verified' && <span className="desk-verify-tag">已验</span>}
              </div>
            ))}

            <div className="actions" style={{ marginTop: 4 }}>
              <button type="button" className="button small" onClick={() => { sound.brassTick(); shell.setWorkId(focusedWork.id); }}>
                在活页稿续写
              </button>
              <button type="button" className="button small" onClick={() => { sound.folioUnfurl(); shell.setWorkId(focusedWork.id); shell.setOverlay('work'); }}>
                步骤 / 文件撤销
              </button>
              {activeWork && (
                <button type="button" className="button small" onClick={() => { sound.brassTick(); void shell.controlRun(focusedWork.id, 'pause'); }}>
                  <Pause size={12} />暂停
                </button>
              )}
              {canResume && (
                <button type="button" className="button small" onClick={() => { sound.brassTick(); void shell.controlRun(focusedWork.id, 'resume'); }}>
                  <Play size={12} />继续
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="desk-ws-empty">
            <p className="muted">书案右侧预留了独立的蓝图工坊位。</p>
            <p className="muted">点击右上「起草」即可派发后台调研或代码改造任务，与 {entityName} 并行推进。</p>
          </div>
        )}
      </div>

      {subagents.length > 0 && (
        <button
          type="button"
          className="desk-receipt"
          title="点击查看子代理详情"
          onClick={() => {
            sound.paperLift();
            shell.setWorkId(subagents[0].id);
            shell.setOverlay('work');
          }}
        >
          <span className="desk-paperclip" aria-hidden="true" />
          <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, marginBottom: 4 }}>
            <span>SUBAGENT SLIP</span>
            <span>×{subagents.length}</span>
          </div>
          {subagents.slice(0, 2).map(ch => (
            <div key={ch.id} className="truncate">• {ch.title} · {statusLabels[ch.status]}</div>
          ))}
        </button>
      )}
    </section>
  );
}

/* ============================================================
   6. VERMILION APPROVAL DECREE / ARCHIVAL STUDIO CRATE
   ============================================================ */
export function ApprovalOrCrateSheet({
  host, state, shell, pos, zIndex, dragging, sound, onStartDrag,
}: {
  host: FrontendHost;
  state: Snapshot;
  shell: DeskShell;
  pos: { x: number; y: number };
  zIndex: number;
  dragging: boolean;
  sound: DeskSoundEngine;
  onStartDrag: (e: ReactPointerEvent<HTMLElement>) => void;
}) {
  const [pendingIdx, setPendingIdx] = useState(0);
  const [stampedBurst, setStampedBurst] = useState(false);
  const prevPendingCount = useRef(shell.pendingRuns.length);

  useEffect(() => {
    if (prevPendingCount.current > 0 && shell.pendingRuns.length < prevPendingCount.current) {
      setStampedBurst(true);
      sound.waxStamp();
      const t = setTimeout(() => setStampedBurst(false), 1200);
      prevPendingCount.current = shell.pendingRuns.length;
      return () => clearTimeout(t);
    }
    prevPendingCount.current = shell.pendingRuns.length;
  }, [shell.pendingRuns.length, sound]);

  const pendingRun = shell.pendingRuns[pendingIdx % Math.max(1, shell.pendingRuns.length)];
  const desktop = host.platform === 'desktop';
  const enabledPlugins = state.plugins.filter(p => p.enabled && p.available).length;

  return (
    <section
      className={`desk-artifact desk-stamp-sheet desk-mob-work${pendingRun ? ' is-pending' : ''}${dragging ? ' is-dragging' : ''}`}
      data-desk-id="approval"
      style={{ left: pos.x, top: pos.y, zIndex, '--enter-delay': '210ms' } as CSSProperties}
    >
      <div className={`desk-tack${pendingRun ? ' is-red is-pulse' : ''}`} />

      {stampedBurst && (
        <div className="desk-wax-burst" aria-hidden="true">
          <span>已落印</span>
        </div>
      )}

      <div className="desk-ss-head desk-drag" onPointerDown={onStartDrag}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {pendingRun ? <ShieldCheck size={14} /> : <Bookmark size={14} />}
          {pendingRun
            ? `朱砂裁决签 · ${pendingRun.pending?.kind === 'question' ? '请主理人答复' : '需要你的批准'}`
            : '书案典藏匣 · 全功能入口'}
        </span>
        {pendingRun ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {shell.pendingRuns.length > 1 && (
              <button type="button" className="desk-mini-btn" onClick={() => setPendingIdx(i => i + 1)}>
                {(pendingIdx % shell.pendingRuns.length) + 1}/{shell.pendingRuns.length} ▸
              </button>
            )}
            <span className="pill">{pendingRun.title}</span>
          </div>
        ) : (
          <span className="desk-crate-stat">{state.models.length} 模型 · {enabledPlugins} 插件</span>
        )}
      </div>

      <div className="desk-ss-body">
        {pendingRun ? (
          <PendingCard channel={host.channel} run={pendingRun} notify={shell.notify} reload={shell.reload} />
        ) : (
          <div className="desk-crate-wrap">
            <div className="desk-crate-grid">
              <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('context'); }}>
                <Layers3 size={16} />
                <span><strong>上下文透视台</strong><small>提示词 · 原则 · 诊断</small></span>
              </button>
              <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('plugins'); }}>
                <Puzzle size={16} />
                <span><strong>插件活页册</strong><small>记忆库 · 定时跟进</small></span>
              </button>
              {desktop && (
                <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('work'); }}>
                  <History size={16} />
                  <span><strong>后台工坊</strong><small>步骤 · 文件变更撤销</small></span>
                </button>
              )}
              <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('settings'); }}>
                <Settings size={16} />
                <span><strong>总控与备份</strong><small>模型 · MCP · JSONL</small></span>
              </button>
              <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('entities'); }}>
                <Users size={16} />
                <span><strong>个体篆刻室</strong><small>{state.entities?.length ?? 1} 位伙伴印章</small></span>
              </button>
              {desktop ? (
                <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('projects'); }}>
                  <FolderOpen size={16} />
                  <span><strong>项目卷宗匣</strong><small>{state.projects.length} 个常用工作区</small></span>
                </button>
              ) : (
                <button type="button" className="desk-crate-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('notifications'); }}>
                  <Bell size={16} />
                  <span><strong>通知信笺</strong><small>{state.notifications.length} 封未读</small></span>
                </button>
              )}
            </div>
            <div className="desk-crate-footer">
              <span><Sparkles size={11} /> 拖曳任意纸件可自由重构桌面 · 双击画布空白处自动居中</span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/* ============================================================
   7. ARCHITECTURAL RULERS + INTERACTIVE DESK MINIMAP
   ============================================================ */
export function DeskRulers({ cam }: { cam: { x: number; y: number; scale: number } }) {
  const stepPx = Math.max(48, Math.round(120 * cam.scale));
  const offX = ((cam.x % stepPx) + stepPx) % stepPx;
  const offY = ((cam.y % stepPx) + stepPx) % stepPx;
  return (
    <>
      <div className="desk-ruler-x" aria-hidden="true"
        style={{ backgroundPositionX: `${offX}px`, backgroundSize: `${stepPx}px 100%, ${stepPx / 5}px 100%` }}>
        <span>X:{Math.round(-cam.x / cam.scale)}</span>
      </div>
      <div className="desk-ruler-y" aria-hidden="true"
        style={{ backgroundPositionY: `${offY}px`, backgroundSize: `100% ${stepPx}px, 100% ${stepPx / 5}px` }}>
        <span>Y:{Math.round(-cam.y / cam.scale)}</span>
      </div>
    </>
  );
}

export function DeskMinimap({
  positions, cam, onJump, hasPending,
}: {
  positions: DeskLayout;
  cam: { x: number; y: number; scale: number };
  onJump: (worldX: number, worldY: number) => void;
  hasPending: boolean;
}) {
  const mapW = 166;
  const mapH = 104;
  const worldW = 1600;
  const worldH = 1000;
  const sx = mapW / worldW;
  const sy = mapH / worldH;

  const vw = typeof window !== 'undefined' ? (window.innerWidth / cam.scale) * sx : 100;
  const vh = typeof window !== 'undefined' ? (window.innerHeight / cam.scale) * sy : 64;
  const vx = (-cam.x / cam.scale) * sx;
  const vy = (-cam.y / cam.scale) * sy;

  const rects: { key: keyof DeskLayout; w: number; h: number; color: string }[] = [
    { key: 'entity', w: 280, h: 196, color: 'var(--brass-b)' },
    { key: 'memory', w: 280, h: 270, color: '#d7b46a' },
    { key: 'followup', w: 270, h: 170, color: '#55514b' },
    { key: 'folio', w: 590, h: 630, color: 'var(--accent)' },
    { key: 'work', w: 410, h: 290, color: '#4c8b76' },
    { key: 'approval', w: 446, h: 320, color: hasPending ? 'var(--danger)' : '#9e845c' },
  ];

  function handleClick(e: React.MouseEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const wx = (e.clientX - box.left) / sx;
    const wy = (e.clientY - box.top) / sy;
    onJump(wx, wy);
  }

  return (
    <div className="desk-minimap" onClick={handleClick} title="点击缩略图平滑漫游至书案任意角落">
      <div className="desk-minimap-label"><Compass size={10} /> DESK MAP</div>
      {rects.map(r => (
        <span
          key={r.key}
          className="desk-mm-item"
          style={{
            left: Math.max(2, positions[r.key].x * sx),
            top: Math.max(2, positions[r.key].y * sy),
            width: Math.max(8, r.w * sx),
            height: Math.max(6, r.h * sy),
            background: r.color,
          }}
        />
      ))}
      <span
        className="desk-mm-viewport"
        style={{
          left: Math.max(-10, Math.min(mapW - 12, vx)),
          top: Math.max(-10, Math.min(mapH - 12, vy)),
          width: Math.min(mapW, Math.max(16, vw)),
          height: Math.min(mapH, Math.max(12, vh)),
        }}
      />
    </div>
  );
}
