import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Bell, FolderOpen, Layers3, PanelRight, Plus, Puzzle, Settings, Users, X } from 'lucide-react';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { Conversation } from '../../../src/frontend/conversation/index.js';
import { PendingCard } from '../../../src/frontend/conversation/Timeline.js';
import { isActive, statusLabels } from '../../../src/frontend/conversation/shared.js';
import { BootGate, NexusOverlays } from '../shared/overlays.js';
import { formatDaysSince, shortPath, useNexusShell, useThemePreference } from '../shared/runtime.js';

function KineticWave({ active, alert, dark }: { active: boolean; alert: boolean; dark: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    let t = 0;
    const draw = () => {
      t += active ? 0.065 : alert ? 0.048 : 0.024;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.beginPath();
      const amp = alert ? 11 : active ? 9 : 4.5;
      const freq = alert ? 0.095 : active ? 0.075 : 0.045;
      for (let x = 0; x < canvas.width; x += 2) {
        const env = Math.sin((x / canvas.width) * Math.PI);
        const y = 20 + Math.sin(x * freq + t * 2.2) * amp * env + Math.cos(x * freq * 2.1 - t * 1.3) * (amp * 0.32) * env;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = alert ? (dark ? '#f26236' : '#d9381e') : (dark ? '#46d696' : '#1b8a5a');
      ctx.lineWidth = 2.2;
      ctx.stroke();
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [active, alert, dark]);

  return <canvas ref={ref} width={260} height={40} aria-hidden="true" />;
}

function StageApp({ host }: { host: FrontendHost }) {
  const shell = useNexusShell(host);
  const { theme, toggleTheme } = useThemePreference('nexus:stage:theme', 'light');
  const [memCursor, setMemCursor] = useState(0);
  const [mobWing, setMobWing] = useState(false);
  const [pendingModal, setPendingModal] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.pack = 'nexus-stage';
    return () => { delete document.documentElement.dataset.pack; };
  }, []);

  useEffect(() => {
    if (!shell.pendingRuns.length) setPendingModal(false);
  }, [shell.pendingRuns.length]);

  return (
    <BootGate host={host} shell={shell} brandTitle="先锋斜切剧场 · Nexus">
      {state => {
        const entity = state.entity;
        const entityName = entity?.name ?? 'Nexus';
        const desktop = host.platform === 'desktop';
        const activeRun = shell.activeRun ?? shell.mainRun;
        const pendingRun = shell.pendingRuns[0];
        const running = Boolean(activeRun && isActive(activeRun));
        const ctx = shell.contextTelemetry.metrics;
        const mems = shell.liveMemory.records;
        const currentMem = mems.length ? mems[memCursor % mems.length] : undefined;
        const turnCount = shell.mainRun?.historyCount ?? 0;
        const outerDash = `${Math.round((ctx.pct / 100) * 226)} 226`;
        const sysDash = `${Math.round((ctx.sysPct / 100) * 170)} 170`;
        const toolDash = `${Math.round((ctx.toolPct / 100) * 170)} 170`;
        const histDash = `${Math.round((ctx.histPct / 100) * 170)} 170`;
        const toolOffset = -Math.round((ctx.sysPct / 100) * 170) - 2;
        const histOffset = toolOffset - Math.round((ctx.toolPct / 100) * 170) - 2;

        return (
          <div className="stage-cinema">
            {/* Far-Left Architectural Registration Rail */}
            <div className="stage-spine-rail" aria-hidden="true">
              <span className="stage-crosshair">+</span>
              <span className="stage-spine-vert">NEXUS CONTINUITY STAGE // {entityName}</span>
              <span>{String(turnCount).padStart(3, '0')}</span>
            </div>

            <div className="stage-ghost-num" aria-hidden="true">{turnCount}</div>

            {/* Diagonal Wing Geometry */}
            <div className="stage-wing-bg" aria-hidden="true" />
            <div className="stage-wing-edge" aria-hidden="true">
              <svg viewBox="0 0 100 100" preserveAspectRatio="none">
                <line x1="15" y1="0" x2="0" y2="100" stroke="var(--accent)" strokeWidth="0.65" />
              </svg>
            </div>

            {/* LEFT MAIN STAGE */}
            <main className="stage-main">
              <header className="stage-header">
                <div className="stage-monolith">
                  <h1 title={shell.workId ? activeRun?.title : entityName}>
                    {shell.workId ? (activeRun?.title || '后台工作') : entityName}
                  </h1>
                  <div className="stage-wave-wrap">
                    <KineticWave active={running} alert={Boolean(pendingRun)} dark={theme === 'dark'} />
                    <span className="stage-wave-meta">
                      DAY {formatDaysSince(entity?.createdAt)} · {shortPath(state.settings.workspace)}
                    </span>
                  </div>
                </div>

                <div className="stage-head-actions">
                  {shell.workId && (
                    <button type="button" className="stage-slash-tag" onClick={() => shell.setWorkId(undefined)}>
                      <span>← 回主交流</span>
                    </button>
                  )}
                  <span className={`stage-slash-tag ${pendingRun ? 'is-hot' : running ? 'is-ok' : ''}`}>
                    <span>
                      {pendingRun ? `● ${shell.pendingRuns.length} 待裁决` : activeRun ? statusLabels[activeRun.status] : '就绪'}
                    </span>
                  </span>
                  <button type="button" className="button small stage-mob-wing-btn"
                    aria-label="打开自主翼面板" onClick={() => setMobWing(true)}>
                    <PanelRight size={16} />自主翼
                  </button>
                </div>
              </header>

              <div className="stage-conv-wrap">
                <Conversation
                  channel={host.channel}
                  state={state}
                  notify={shell.notify}
                  reload={shell.reload}
                  workId={shell.workId}
                  onArtifact={shell.openArtifact}
                  onOpenWork={id => shell.setWorkId(id)}
                  onSettings={() => shell.setOverlay('settings')}
                  onNewWork={atts => shell.openNewWork(atts)}
                />
              </div>
            </main>

            {/* Mobile Scrim */}
            <div className={`stage-mob-scrim${mobWing ? ' is-mob-open' : ''}`} onClick={() => setMobWing(false)} />

            {/* RIGHT DIAGONAL AUTONOMOUS WING */}
            <aside className={`stage-wing${mobWing ? ' is-mob-open' : ''}`} aria-label="后台自主翼">
              <div className="stage-wing-top">
                <div className="stage-entity-tabs">
                  {state.entities?.slice(0, 3).map((item, idx) => (
                    <button key={item.id} type="button"
                      className={item.id === entity?.id ? 'is-active' : undefined}
                      onClick={() => { setMobWing(false); void shell.switchEntity(item.id); }}>
                      {String(idx + 1).padStart(2, '0')} {item.name}
                    </button>
                  ))}
                  <button type="button" title="管理与新建个体" onClick={() => { setMobWing(false); shell.setOverlay('entities'); }}>
                    <Users size={13} />
                  </button>
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  {state.notifications.length > 0 && (
                    <button type="button" className="stage-wing-util" aria-label="通知" onClick={() => { setMobWing(false); shell.setOverlay('notifications'); }}>
                      <Bell size={13} /> {state.notifications.length}
                    </button>
                  )}
                  <button type="button" className="stage-wing-util" onClick={toggleTheme}>
                    {theme === 'dark' ? '骨白' : '暗域'}
                  </button>
                  {mobWing && (
                    <button type="button" className="stage-wing-util" aria-label="关闭自主翼" onClick={() => setMobWing(false)}>
                      <X size={13} />
                    </button>
                  )}
                </div>
              </div>

              {/* Dual-Ring Context Telemetry Gauge */}
              <button type="button" className="stage-gauge-btn" onClick={() => { setMobWing(false); shell.setOverlay('context'); }}>
                <svg className="stage-gauge-svg" viewBox="0 0 88 88">
                  <circle cx="44" cy="44" r="36" fill="none" stroke="rgba(255,255,255,0.10)" strokeWidth="5" />
                  <circle cx="44" cy="44" r="36" fill="none" stroke="var(--stage-wing-ink)" strokeWidth="5"
                    strokeDasharray={outerDash} transform="rotate(-90 44 44)" />
                  <circle cx="44" cy="44" r="27" fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="4" />
                  <circle cx="44" cy="44" r="27" fill="none" stroke="var(--accent)" strokeWidth="4"
                    strokeDasharray={sysDash} transform="rotate(-90 44 44)" />
                  <circle cx="44" cy="44" r="27" fill="none" stroke="var(--stage-gold)" strokeWidth="4"
                    strokeDasharray={toolDash} strokeDashoffset={toolOffset} transform="rotate(-90 44 44)" />
                  <circle cx="44" cy="44" r="27" fill="none" stroke="var(--success)" strokeWidth="4"
                    strokeDasharray={histDash} strokeDashoffset={histOffset} transform="rotate(-90 44 44)" />
                  <text x="44" y="48" textAnchor="middle" fill="currentColor" fontSize="12.5" fontFamily="var(--mono)" fontWeight="800">
                    {ctx.win > 0 ? `${Math.round(ctx.pct)}%` : 'CTX'}
                  </text>
                </svg>
                <div className="stage-tel-meta">
                  <strong style={{ fontSize: 15 }}>上下文 · {ctx.input ? ctx.input.toLocaleString('zh-CN') : '点击透视'}</strong>
                  <div className="stage-tel-segs">
                    <span><i style={{ background: 'var(--accent)' }} />原则 {ctx.sysPct}%</span>
                    <span><i style={{ background: 'var(--stage-gold)' }} />工具 {ctx.toolPct}%</span>
                    <span><i style={{ background: 'var(--success)' }} />历史 {ctx.histPct}%</span>
                  </div>
                  <span style={{ fontFamily: 'var(--mono)', fontSize: 10, color: 'var(--stage-wing-subtle)' }}>
                    点击透视提示词 · 编辑原则 · 请求诊断 ↗
                  </span>
                </div>
              </button>

              {/* Kinetic Diagonal Action Slash */}
              {pendingRun ? (
                <button type="button" className="stage-action-slash" onClick={() => { setMobWing(false); setPendingModal(true); }}>
                  <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5, letterSpacing: '0.14em' }}>
                    ACTION SLASH // {pendingRun.pending?.kind === 'question' ? 'QUESTION' : 'APPROVAL'}
                  </span>
                  <strong style={{ fontSize: 15.5 }}>{pendingRun.title} · 等待落槌</strong>
                  <span style={{ fontSize: 12, opacity: 0.92 }}>点按展开完整 Diff / 提问裁决幕布 →</span>
                </button>
              ) : desktop ? (
                <button type="button" className="stage-action-slash is-calm" onClick={() => { setMobWing(false); shell.openNewWork([]); }}>
                  <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5, letterSpacing: '0.14em', color: 'var(--success)' }}>
                    AUTONOMOUS ENGINE // READY
                  </span>
                  <strong style={{ fontSize: 15 }}><Plus size={14} /> 发起新的后台工作</strong>
                  <span style={{ fontSize: 11.5, opacity: 0.78 }}>前台从容陪伴，后台独立推进</span>
                </button>
              ) : null}

              {/* Brutalist-Editorial Index Ledger */}
              <div className="stage-ledger">
                {desktop && (
                  <div className="stage-ledger-row">
                    <div className="stage-ledger-num">{String(shell.works.length).padStart(2, '0')}</div>
                    <div className="stage-ledger-body">
                      <div className="stage-ledger-k">
                        <span>BACKGROUND WORKS</span>
                        <button type="button" style={{ border: 0, background: 'transparent', textDecoration: 'underline' }}
                          onClick={() => { setMobWing(false); shell.setOverlay('work'); }}>全部/归档</button>
                      </div>
                      {shell.works.length ? shell.works.slice(0, 3).map(w => (
                        <button key={w.id} type="button" className="stage-work-link"
                          onClick={() => { setMobWing(false); shell.setWorkId(w.id); }}>
                          <span className="truncate">{w.title}</span>
                          <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5, color: isActive(w) ? 'var(--success)' : 'var(--stage-wing-muted)' }}>
                            {statusLabels[w.status]}
                          </span>
                        </button>
                      )) : <p>当前无活跃后台工作。</p>}
                    </div>
                  </div>
                )}

                <div className="stage-ledger-row">
                  <div className="stage-ledger-num is-gold">WK</div>
                  <div className="stage-ledger-body">
                    <div className="stage-ledger-k">
                      <span>NEXT WAKE // FOLLOWUP</span>
                      {shell.liveFollowup.plugin && (
                        <button type="button" style={{ border: 0, background: 'transparent', textDecoration: 'underline' }}
                          onClick={() => void shell.liveFollowup.cycleWakePolicy()}>
                          {{ off: '已关', notify: '仅通知', run: '允许执行' }[shell.liveFollowup.plugin.wakePolicy]}
                        </button>
                      )}
                    </div>
                    <div className="stage-wake-clock">{shell.liveFollowup.nextDue?.timeLabel ?? '--:--'}</div>
                    <p>{shell.liveFollowup.nextDue?.topic ?? (shell.liveFollowup.enabled ? '暂无待触发定时跟进' : '可在插件中启用「定时跟进与提醒」')}</p>
                  </div>
                </div>

                <div className="stage-ledger-row">
                  <div className="stage-ledger-num is-hot">{mems.length ? String((memCursor % mems.length) + 1).padStart(2, '0') : '00'}</div>
                  <div className="stage-ledger-body">
                    <div className="stage-ledger-k">
                      <span>MEMORY ({mems.length})</span>
                      {mems.length > 1 && (
                        <button type="button" style={{ border: 0, background: 'transparent', textDecoration: 'underline' }}
                          onClick={() => setMemCursor(c => c + 1)}>下一则 ▸</button>
                      )}
                    </div>
                    <p>{currentMem ? currentMem.excerpt.slice(0, 100) : (shell.liveMemory.enabled ? '暂无记忆沉淀。' : '可在插件中启用「记忆与成长」。')}</p>
                  </div>
                </div>
              </div>

              <footer className="stage-wing-foot">
                {desktop && (
                  <button type="button" onClick={() => { setMobWing(false); shell.setOverlay('projects'); }}>
                    <FolderOpen size={12} /> 项目
                  </button>
                )}
                <button type="button" onClick={() => { setMobWing(false); shell.setOverlay('context'); }}>
                  <Layers3 size={12} /> 上下文
                </button>
                <button type="button" onClick={() => { setMobWing(false); shell.setOverlay('plugins'); }}>
                  <Puzzle size={12} /> 插件 ({state.plugins.length})
                </button>
                <button type="button" onClick={() => { setMobWing(false); shell.setOverlay('settings'); }}>
                  <Settings size={12} /> 设置/备份 ↗
                </button>
              </footer>
            </aside>

            {/* DEDICATED ARCHITECTURAL DIFF / QUESTION DECISION CURTAIN */}
            {pendingModal && pendingRun && (
              <div className="pack-overlay-backdrop" role="dialog" aria-modal="true" aria-label="裁决幕布"
                onClick={e => { if (e.target === e.currentTarget) setPendingModal(false); }}>
                <section className="pack-overlay-sheet">
                  <header className="pack-overlay-head">
                    <div className="pack-overlay-title-wrap">
                      <span className="pack-overlay-kicker">ACTION SLASH // {pendingRun.title}</span>
                      <h2>{pendingRun.pending?.kind === 'question' ? '需要你的回答' : '批准或拒绝操作'}</h2>
                    </div>
                    <button type="button" className="icon-button pack-overlay-close" aria-label="关闭" onClick={() => setPendingModal(false)}>
                      <X size={18} />
                    </button>
                  </header>
                  <div className="pack-overlay-body">
                    <PendingCard channel={host.channel} run={pendingRun} notify={shell.notify} reload={shell.reload} />
                  </div>
                </section>
              </div>
            )}

            <NexusOverlays host={host} shell={shell} subtitle="AVANT-GARDE STAGE // HOST LAYER"
              onOpenWorkInStage={id => { shell.setWorkId(id); shell.setOverlay(null); }} />
          </div>
        );
      }}
    </BootGate>
  );
}

export function mount(container: HTMLElement, host: FrontendHost): () => void {
  const root = createRoot(container);
  root.render(<StageApp host={host} />);
  return () => root.unmount();
}
