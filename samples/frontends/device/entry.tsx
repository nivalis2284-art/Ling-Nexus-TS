import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Bell, Maximize2, Minimize2, Plus } from 'lucide-react';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { WorkPanel } from '../../../src/frontend/context/index.js';
import { Conversation } from '../../../src/frontend/conversation/index.js';
import { isActive, statusLabels } from '../../../src/frontend/conversation/shared.js';
import { BootGate, NexusOverlays } from '../shared/overlays.js';
import { formatDaysSince, useCompactViewport, useNexusShell } from '../shared/runtime.js';

const finishes = [['ceramic', 'CERAMIC'], ['graphite', 'GRAPHITE'], ['olive', 'FIELD OLIVE']] as const;
const effortNames: Record<string, string> = {
  none: '关', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高',
};
const cartPalette = ['#319982', '#4b6fc4', '#c9784c', '#8a5fa8', '#68864c'];

function OledOscilloscope({ running, pending }: { running: boolean; pending: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    let t = 0;
    const draw = () => {
      t += running ? 0.075 : pending ? 0.05 : 0.028;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.strokeStyle = 'rgba(241,232,210,0.10)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, 28); ctx.lineTo(canvas.width, 28); ctx.stroke();
      ctx.strokeStyle = pending ? '#ffb321' : running ? '#5ce09e' : '#39bfa2';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      const amp = pending ? 14 : running ? 16 : 7;
      for (let x = 0; x < canvas.width; x += 2) {
        const env = Math.sin((x / canvas.width) * Math.PI);
        const y = 28 + Math.sin(x * 0.055 + t * 2.1) * amp * env + Math.cos(x * 0.14 - t * 3.1) * (amp * 0.4) * env;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [running, pending]);

  return <canvas ref={ref} width={440} height={56} aria-hidden="true" />;
}

function DeviceApp({ host }: { host: FrontendHost }) {
  const shell = useNexusShell(host);
  const compact = useCompactViewport('(max-width: 820px)');
  const [finishIdx, setFinishIdx] = useState(() => {
    try {
      const saved = localStorage.getItem('nexus:device:finish');
      const idx = finishes.findIndex(([id]) => id === saved);
      return idx >= 0 ? idx : 0;
    } catch { return 0; }
  });
  const [sfxOn, setSfxOn] = useState(true);
  const [screenMode, setScreenMode] = useState<'talk' | 'work' | 'ctx'>('talk');
  const [zoomed, setZoomed] = useState(false);
  const [scale, setScale] = useState(1);
  const [jogDeg, setJogDeg] = useState(0);
  const [receipts, setReceipts] = useState<{ key: string; title: string; body: string; meta: string }[]>([]);
  const receiptSeq = useRef(0);
  const audioRef = useRef<AudioContext>(undefined);
  const oledBodyRef = useRef<HTMLDivElement>(null);

  const clickSound = useCallback((freq = 1200, dur = 0.018, gain = 0.05) => {
    if (!sfxOn) return;
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      audioRef.current = audioRef.current ?? new Ctx();
      const ctx = audioRef.current;
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'triangle';
      o.frequency.setValueAtTime(freq, ctx.currentTime);
      o.frequency.exponentialRampToValueAtTime(180, ctx.currentTime + dur);
      g.gain.setValueAtTime(gain, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + dur);
      o.connect(g); g.connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + dur);
    } catch { /* Audio optional. */ }
  }, [sfxOn]);

  useEffect(() => {
    document.documentElement.dataset.pack = 'nexus-device';
    return () => {
      delete document.documentElement.dataset.pack;
      delete document.documentElement.dataset.body;
    };
  }, []);

  useEffect(() => {
    const body = finishes[finishIdx][0];
    document.documentElement.dataset.body = body;
    document.documentElement.dataset.theme = body === 'ceramic' ? 'light' : 'dark';
    try { localStorage.setItem('nexus:device:finish', body); } catch { /* Storage optional. */ }
  }, [finishIdx]);

  useEffect(() => {
    const updateScale = () => {
      if (window.innerWidth <= 820) { setScale(1); return; }
      const s = Math.min(1, (window.innerWidth - 36) / 1180, (window.innerHeight - 96) / 676);
      setScale(Number(s.toFixed(3)));
    };
    updateScale();
    window.addEventListener('resize', updateScale);
    return () => window.removeEventListener('resize', updateScale);
  }, []);

  useEffect(() => {
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && zoomed && !document.querySelector('dialog[open]')) setZoomed(false);
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [zoomed]);

  return (
    <BootGate host={host} shell={shell} brandTitle="灵枢机 LN-01 · Nexus">
      {state => {
        const entity = state.entity;
        const entityName = entity?.name ?? '灵';
        const desktop = host.platform === 'desktop';
        const activeRun = shell.activeRun ?? shell.mainRun;
        const running = Boolean(activeRun && isActive(activeRun));
        const pendingRun = shell.pendingRuns[0];
        const ctx = shell.contextTelemetry.metrics;
        const needleDeg = -50 + Math.min(100, ctx.pct);

        const isMain = !activeRun || activeRun.scope === 'main';
        const currentModelId = activeRun?.modelId ?? (isMain ? state.settings.mainModelId : undefined);
        const modelIdx = Math.max(0, state.models.findIndex(m => m.id === (currentModelId ?? state.settings.mainModelId)));
        const currentModel = state.models[modelIdx];
        const modelAngle = state.models.length > 1 ? -60 + (modelIdx / (state.models.length - 1)) * 120 : 0;

        const efforts = [...new Set([...(currentModel?.capabilities?.effort ?? []), ...(currentModel?.effort ? [currentModel.effort] : [])])];
        const currentEffort = activeRun?.modelEffort !== undefined
          ? activeRun.modelEffort
          : isMain && !activeRun?.modelId ? state.settings.mainEffort : undefined;
        const effortOptions: (string | undefined)[] = [undefined, ...efforts];
        const effortIdx = Math.max(0, effortOptions.findIndex(v => v === currentEffort));
        const effortAngle = effortOptions.length > 1 ? -70 + (effortIdx / (effortOptions.length - 1)) * 140 : 0;

        async function cycleModel(dir = 1) {
          clickSound(1500, 0.015, 0.045);
          if (!state.models.length) { shell.setOverlay('settings'); return; }
          const next = state.models[(modelIdx + dir + state.models.length) % state.models.length];
          try {
            await host.channel.call(isMain ? 'conversation.model' : 'run.model', { runId: activeRun?.id, modelId: next.id });
            await shell.reload();
            shell.notify(`旋钮已切至模型：${next.label || next.model}`, 'success');
          } catch (err) { shell.notify(err instanceof Error ? err.message : String(err), 'error'); }
        }

        async function cycleEffort(dir = 1) {
          clickSound(1650, 0.014, 0.045);
          if (!currentModel || effortOptions.length <= 1) {
            shell.notify('当前模型无可选思考强度档位。', 'success');
            return;
          }
          const next = effortOptions[(effortIdx + dir + effortOptions.length) % effortOptions.length];
          try {
            await host.channel.call(isMain ? 'conversation.model' : 'run.model', {
              runId: activeRun?.id, modelId: currentModel.id, effort: next,
            });
            await shell.reload();
            shell.notify(`思考强度已旋切至：${next ? (effortNames[next] ?? next) : '默认'}`, 'success');
          } catch (err) { shell.notify(err instanceof Error ? err.message : String(err), 'error'); }
        }

        function printMemoryReceipt() {
          clickSound(2100, 0.035, 0.04);
          if (!shell.liveMemory.enabled) {
            shell.setOverlay('plugins');
            shell.notify('请先在插件中安装并启用「记忆与成长」。', 'success');
            return;
          }
          const list = shell.liveMemory.records;
          if (!list.length) {
            shell.setOverlay('plugins');
            shell.notify('记忆库为空，可在插件页新增手动记忆。', 'success');
            return;
          }
          const item = list[receiptSeq.current % list.length];
          const num = ++receiptSeq.current;
          setReceipts(prev => [
            ...prev.slice(-2),
            {
              key: `${item.id}:${num}`,
              title: `${item.pinned ? '置顶 · ' : ''}${item.label || item.kind} #${String(num).padStart(3, '0')}`,
              body: item.excerpt.slice(0, 110) + (item.excerpt.length > 110 ? '…' : ''),
              meta: new Date(item.at).toLocaleDateString('zh-CN'),
            },
          ]);
        }

        function scrollHistoryByJog(delta: number) {
          clickSound(1400, 0.01, 0.03);
          setJogDeg(d => d + delta * 24);
          const scroller = oledBodyRef.current?.querySelector<HTMLElement>('.conversation-scroll, .dev-oled-scroll');
          if (scroller) scroller.scrollBy({ top: delta * 140, behavior: 'smooth' });
        }

        const workSlots = [0, 1, 2, 3].map(i => shell.works[i]);
        const barFill = (p: number) => '█'.repeat(Math.round(p / 5)) + '░'.repeat(Math.max(0, 20 - Math.round(p / 5)));

        return (
          <div className="dev-stage">
            <div className="dev-rig" style={compact ? undefined : { transform: `scale(${scale})` }}>
              {/* TOP-LOADING RIBBED CARTRIDGES */}
              <div className="dev-carts" aria-label="个体卡带槽">
                {state.entities?.slice(0, 3).map((item, idx) => (
                  <button key={item.id} type="button"
                    className={`dev-cart${item.id === entity?.id ? ' is-in' : ''}`}
                    style={{ background: item.color || cartPalette[idx % cartPalette.length] }}
                    onClick={() => { clickSound(520, 0.04, 0.06); void shell.switchEntity(item.id); }}>
                    <span className="dev-cart-label">
                      <b><span className="truncate">{item.name}</span><span>0{idx + 1}</span></b>
                      <small>{item.id === entity?.id ? `DAY ${formatDaysSince(item.createdAt)}` : 'STANDBY'}</small>
                    </span>
                  </button>
                ))}
                <button type="button" className="dev-cart is-add" title="管理与新建个体卡带"
                  onClick={() => { clickSound(900, 0.02); shell.setOverlay('entities'); }}>
                  <span className="dev-cart-label"><b><Plus size={12} /></b><small>卡带</small></span>
                </button>
              </div>

              {/* EJECTED THERMAL MEMORY RECEIPTS */}
              <div className="dev-paper-out">
                {receipts.map(r => (
                  <button key={r.key} type="button" className="dev-receipt" title="点击撕下小票"
                    onClick={() => { clickSound(1800, 0.02, 0.03); setReceipts(list => list.filter(x => x.key !== r.key)); }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
                      <span>NEXUS · {entityName}</span><span>{r.meta}</span>
                    </div>
                    <hr />
                    <div style={{ fontSize: 9.5, opacity: 0.7 }}>{r.title}</div>
                    <div style={{ margin: '4px 0' }}>{r.body}</div>
                    <hr />
                    <div style={{ textAlign: 'center', opacity: 0.45, letterSpacing: -1 }}>▌▎▌█▎▌▌▎█▌▎▌█▎</div>
                  </button>
                ))}
              </div>

              {/* CHASSIS */}
              <div className="dev-chassis">
                <i className="dev-screw" style={{ left: 14, top: 14 }} />
                <i className="dev-screw" style={{ right: 14, top: 14 }} />
                <i className="dev-screw" style={{ left: 14, bottom: 14 }} />
                <i className="dev-screw" style={{ right: 14, bottom: 14 }} />

                <header className="dev-top">
                  <div className="dev-brand">
                    <span className="dev-pwr" />
                    <strong>NEXUS</strong>
                    <span className="dev-eng">LN-01 · 灵枢机</span>
                  </div>
                  <div className="dev-slot-wrap">
                    <div className="dev-slot" />
                    <span className="dev-eng">thermal memory printer</span>
                  </div>
                  <div className="dev-top-right">
                    <div className="dev-grille" />
                    {state.notifications.length > 0 && (
                      <button type="button" className="dev-hw-btn" onClick={() => shell.setOverlay('notifications')}>
                        <Bell size={11} /> {state.notifications.length}
                      </button>
                    )}
                    <button type="button" className="dev-hw-btn" onClick={() => { setSfxOn(v => !v); }}>
                      SFX: {sfxOn ? 'ON' : 'OFF'}
                    </button>
                    <button type="button" className="dev-hw-btn" onClick={() => { clickSound(900, 0.02); setFinishIdx(i => (i + 1) % finishes.length); }}>
                      {finishes[finishIdx][1]}
                    </button>
                    <button type="button" className="dev-hw-btn" title="打开设置、服务商、插件与备份"
                      onClick={() => { clickSound(780, 0.02); shell.setOverlay('settings'); }}>
                      设置
                    </button>
                  </div>
                </header>

                <div className="dev-main">
                  {/* LEFT: OLED DISPLAY (ZOOMABLE TO FULLSCREEN!) */}
                  <section className={`dev-bezel${zoomed ? ' is-zoomed' : ''}`}>
                    <div className="dev-screen">
                      <div className="dev-oled-head">
                        <span className="truncate">
                          <strong style={{ color: 'var(--accent)' }}>{shell.workId ? (activeRun?.title || 'WORK') : entityName}</strong>
                          {' · '}{currentModel?.label || currentModel?.model || '未选模型'}
                          {activeRun ? ` · ${statusLabels[activeRun.status]}` : ''}
                        </span>
                        <div className="dev-oled-tabs">
                          {shell.workId && (
                            <button type="button" className="dev-oled-tab" onClick={() => { shell.setWorkId(undefined); setScreenMode('talk'); }}>
                              MAIN
                            </button>
                          )}
                          <button type="button" className={`dev-oled-tab${screenMode === 'talk' ? ' is-active' : ''}`}
                            onClick={() => { clickSound(1250, 0.012); setScreenMode('talk'); }}>TALK</button>
                          {desktop && (
                            <button type="button" className={`dev-oled-tab${screenMode === 'work' ? ' is-active' : ''}`}
                              onClick={() => { clickSound(1250, 0.012); setScreenMode('work'); }}>WORK</button>
                          )}
                          <button type="button" className={`dev-oled-tab${screenMode === 'ctx' ? ' is-active' : ''}`}
                            onClick={() => { clickSound(1250, 0.012); setScreenMode('ctx'); }}>CTX</button>
                          <button type="button" className="dev-oled-tab" title={zoomed ? '退出全屏屏幕' : '全屏放大屏幕'}
                            aria-label={zoomed ? '退出全屏屏幕' : '全屏放大屏幕'}
                            onClick={() => { clickSound(1000, 0.02); setZoomed(z => !z); }}>
                            {zoomed ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
                          </button>
                        </div>
                      </div>

                      <div className="dev-scope-row">
                        <OledOscilloscope running={running} pending={Boolean(pendingRun)} />
                        <div className="dev-scope-info">
                          <div style={{ color: pendingRun ? '#ffb321' : running ? '#5ce09e' : 'var(--accent)' }}>
                            {pendingRun ? 'AWAIT AUTH' : running ? 'STREAMING' : 'STANDBY'}
                          </div>
                          <div>{ctx.input ? `${ctx.input.toLocaleString('zh-CN')} TOK` : 'READY'}</div>
                        </div>
                      </div>

                      <div className="dev-oled-body" ref={oledBodyRef}>
                        {screenMode === 'talk' && (
                          <Conversation
                            channel={host.channel}
                            state={state}
                            notify={shell.notify}
                            reload={shell.reload}
                            workId={shell.workId}
                            onArtifact={shell.openArtifact}
                            onOpenWork={id => { shell.setWorkId(id); setScreenMode('talk'); }}
                            onSettings={() => shell.setOverlay('settings')}
                            onNewWork={atts => shell.openNewWork(atts)}
                          />
                        )}
                        {screenMode === 'work' && (
                          <div className="dev-oled-scroll">
                            <WorkPanel
                              channel={host.channel}
                              state={state}
                              notify={shell.notify}
                              reload={shell.reload}
                              workId={shell.workId}
                              onOpenWork={id => { shell.setWorkId(id); setScreenMode('talk'); }}
                              onNewWork={() => shell.openNewWork([])}
                              onRemovingWork={shell.removingWork}
                              onRemovedWork={shell.removedWork}
                              onSettings={() => shell.setOverlay('settings')}
                            />
                          </div>
                        )}
                        {screenMode === 'ctx' && (
                          <div className="dev-oled-scroll">
                            <div style={{ color: 'var(--accent)', marginBottom: 8 }}>
                              CONTEXT SPECTRUM // {ctx.input.toLocaleString('zh-CN')} / {ctx.win ? ctx.win.toLocaleString('zh-CN') : '—'} TOK
                            </div>
                            <pre style={{ margin: '0 0 12px' }}>
{`SYS_PROMPT  ${String(ctx.sysPct).padStart(2)}%  ${barFill(ctx.sysPct)}
TOOL_DEFS   ${String(ctx.toolPct).padStart(2)}%  ${barFill(ctx.toolPct)}
HISTORY     ${String(ctx.histPct).padStart(2)}%  ${barFill(ctx.histPct)}`}
                            </pre>
                            <div className="actions">
                              <button type="button" className="button small" onClick={() => shell.setOverlay('context')}>
                                打开完整提示词 / 原则 / 请求诊断
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </section>

                  {/* RIGHT: PRECISION HARDWARE CONTROL DECK */}
                  <section className="dev-controls">
                    {/* ANALOG VU METER */}
                    <div className="dev-well">
                      <div className="dev-w-row">
                        <span className="dev-eng">context vu</span>
                        <span className="dev-eng">{ctx.win > 0 ? `${Math.round(ctx.pct)}%` : '—'}</span>
                      </div>
                      <button type="button" className="dev-vu-face" title="点击打开完整上下文面板" onClick={() => shell.setOverlay('context')}>
                        <svg viewBox="0 0 200 104">
                          {Array.from({ length: 11 }, (_, i) => {
                            const a = (-50 + i * 10) * Math.PI / 180;
                            const r1 = i % 5 === 0 ? 60 : 68;
                            const x1 = 100 + Math.sin(a) * r1;
                            const y1 = 98 - Math.cos(a) * r1;
                            const x2 = 100 + Math.sin(a) * 77;
                            const y2 = 98 - Math.cos(a) * 77;
                            return <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} stroke={i >= 8 ? '#c82d12' : '#2b2b2e'} strokeWidth={i % 5 === 0 ? 2 : 1.1} />;
                          })}
                          <line x1="100" y1="98" x2="100" y2="20" stroke="#c82d12" strokeWidth="2.2" strokeLinecap="round"
                            style={{ transformOrigin: '100px 98px', transform: `rotate(${needleDeg}deg)`, transition: 'transform 0.55s cubic-bezier(0.28,1.55,0.48,1)' }} />
                          <circle cx="100" cy="98" r="6" fill="#252629" />
                          <text x="100" y="72" fontSize="8" textAnchor="middle" fill="#79756c" fontFamily="Consolas" letterSpacing="2">CTX %</text>
                        </svg>
                      </button>
                    </div>

                    {/* LCD WAKE CLOCK */}
                    <div className="dev-well">
                      <div className="dev-w-row">
                        <span className="dev-eng">next wake</span>
                        <span className="dev-eng">followup</span>
                      </div>
                      <button type="button" className="dev-lcd-btn" onClick={() => shell.setOverlay('plugins')}>
                        <div className="dev-lcd">
                          {shell.liveFollowup.nextDue?.timeLabel ?? '--:--'}
                          <small>{shell.liveFollowup.plugin?.wakePolicy === 'run' ? 'ALM' : 'OFF'}</small>
                        </div>
                        <div className="truncate" style={{ fontSize: 11, marginTop: 6 }}>
                          {shell.liveFollowup.nextDue?.topic ?? '点此配置定时跟进'}
                        </div>
                      </button>
                    </div>

                    {/* MODEL ROTARY KNOB */}
                    <div className="dev-well dev-knob-cell">
                      <button type="button" className="dev-knob" aria-label="旋切生成模型"
                        title="点击或滚动切换模型"
                        style={{ transform: `rotate(${modelAngle}deg)` }}
                        onClick={() => void cycleModel(1)}
                        onWheel={e => { e.preventDefault(); void cycleModel(e.deltaY > 0 ? 1 : -1); }} />
                      <div className="dev-knob-label">
                        <span className="dev-eng">model</span>
                        <strong className="truncate" style={{ maxWidth: 112 }}>{currentModel?.label || currentModel?.model || '未配置'}</strong>
                      </div>
                    </div>

                    {/* EFFORT ROTARY KNOB */}
                    <div className="dev-well dev-knob-cell">
                      <button type="button" className="dev-knob" aria-label="旋切思考强度"
                        title="点击或滚动切换思考强度"
                        style={{ transform: `rotate(${effortAngle}deg)` }}
                        onClick={() => void cycleEffort(1)}
                        onWheel={e => { e.preventDefault(); void cycleEffort(e.deltaY > 0 ? 1 : -1); }} />
                      <div className="dev-knob-label">
                        <span className="dev-eng">effort</span>
                        <strong>{currentEffort ? (effortNames[currentEffort] ?? currentEffort) : '默认'}</strong>
                      </div>
                    </div>

                    {/* 2x2 BACKLIT ACRYLIC WORK / FUNCTION LENSES */}
                    <div className="dev-leds">
                      {desktop ? workSlots.map((w, i) => {
                        const lensCls = !w ? '' : w.pending ? 'is-amber' : isActive(w) ? 'is-green' : '';
                        return (
                          <button key={i} type="button"
                            className={`dev-led-btn${w && shell.workId === w.id ? ' is-sel' : ''}`}
                            onClick={() => {
                              clickSound(1100, 0.015);
                              if (w) { shell.setWorkId(w.id); setScreenMode('work'); }
                              else shell.openNewWork([]);
                            }}>
                            <span className={`dev-lens ${lensCls}`} />
                            <span className="dev-led-text">
                              <b>{w ? `W${i + 1} ${w.title}` : `W${i + 1} 新建后台工作`}</b>
                              <small>{w ? statusLabels[w.status] : 'EMPTY SLOT'}</small>
                            </span>
                          </button>
                        );
                      }) : (
                        <>
                          <button type="button" className="dev-led-btn" onClick={() => shell.setOverlay('plugins')}>
                            <span className={`dev-lens ${shell.liveMemory.enabled ? 'is-green' : ''}`} />
                            <span className="dev-led-text"><b>记忆库</b><small>{shell.liveMemory.records.length} 条记录</small></span>
                          </button>
                          <button type="button" className="dev-led-btn" onClick={() => shell.setOverlay('plugins')}>
                            <span className={`dev-lens ${shell.liveFollowup.enabled ? 'is-amber' : ''}`} />
                            <span className="dev-led-text"><b>定时跟进</b><small>{shell.liveFollowup.records.length} 项安排</small></span>
                          </button>
                          <button type="button" className="dev-led-btn" onClick={() => shell.setOverlay('context')}>
                            <span className="dev-lens is-green" />
                            <span className="dev-led-text"><b>上下文与原则</b><small>CONTEXT</small></span>
                          </button>
                          <button type="button" className="dev-led-btn" onClick={() => shell.setOverlay('settings')}>
                            <span className="dev-lens" />
                            <span className="dev-led-text"><b>设置与备份</b><small>JSONL / PACKS</small></span>
                          </button>
                        </>
                      )}
                    </div>

                    {/* SCULPTED PBT KEYS + KNURLED JOG WHEEL */}
                    <div className="dev-bottom-row">
                      <div className="dev-keys">
                        <button type="button" className="dev-key is-orange"
                          onClick={() => {
                            clickSound(720, 0.03, 0.07);
                            if (pendingRun) {
                              shell.setWorkId(pendingRun.scope === 'main' ? undefined : pendingRun.id);
                              setScreenMode('talk');
                              setZoomed(true);
                            } else if (desktop) {
                              shell.openNewWork([]);
                            } else {
                              shell.setOverlay('plugins');
                            }
                          }}>
                          {pendingRun && <span className="dev-pinhole" />}
                          {pendingRun ? '审阅裁决' : desktop ? '新建工作' : '插件'}
                          <small>{pendingRun ? 'REVIEW' : desktop ? 'NEW WORK' : 'PLUGINS'}</small>
                        </button>

                        <button type="button" className="dev-key"
                          onClick={() => {
                            clickSound(480, 0.028, 0.06);
                            if (running && activeRun) void shell.controlRun(activeRun.id, 'stop');
                            else shell.setOverlay('settings');
                          }}>
                          {running ? '急停运行' : '工程设置'}
                          <small>{running ? 'STOP' : 'SERVICE'}</small>
                        </button>

                        <button type="button" className="dev-key is-white" onClick={printMemoryReceipt}>
                          打印记忆
                          <small>PRINT MEM</small>
                        </button>
                      </div>

                      <div className="dev-jog-cell">
                        <div className="dev-jog" title="滚动拨盘翻阅屏幕历史"
                          onWheel={e => { e.preventDefault(); scrollHistoryByJog(e.deltaY > 0 ? 1 : -1); }}
                          onClick={() => scrollHistoryByJog(-1)}>
                          <div className="dev-jog-inner" style={{ transform: `rotate(${jogDeg}deg)` }}>
                            <span className="dev-jog-dimple" />
                          </div>
                        </div>
                        <span className="dev-eng">history ⟲</span>
                      </div>
                    </div>
                  </section>
                </div>
              </div>
            </div>

            <NexusOverlays host={host} shell={shell} subtitle="LN-01 SERVICE BAY // HOST SETTINGS"
              onOpenWorkInStage={id => { shell.setWorkId(id); setScreenMode('talk'); shell.setOverlay(null); }} />
          </div>
        );
      }}
    </BootGate>
  );
}

export function mount(container: HTMLElement, host: FrontendHost): () => void {
  const root = createRoot(container);
  root.render(<DeviceApp host={host} />);
  return () => root.unmount();
}
