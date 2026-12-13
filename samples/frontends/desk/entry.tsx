import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type PointerEvent as ReactPointerEvent, type WheelEvent as ReactWheelEvent,
} from 'react';
import { createRoot } from 'react-dom/client';
import {
  Bell, FolderOpen, History, Layers3, LayoutGrid, Map as MapIcon, Moon,
  Puzzle, Search, Settings, Sun, Users, Volume2, VolumeX,
} from 'lucide-react';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import { isActive } from '../../../src/frontend/conversation/shared.js';
import {
  shortPath, useCompactViewport, useNexusShell, useThemePreference,
} from '../shared/runtime.js';
import {
  ApprovalOrCrateSheet, BlueprintWorkSheet, BrassPaperweight, CottonFolio,
  DeskMinimap, DeskRulers, LuhmannTray, SplitFlapClock,
} from './desk-artifacts.js';
import { DeskQuickPalette } from './desk-palette.js';
import { DeskArchivalSheets, DeskBootGate } from './desk-sheets.js';
import {
  DESK_DENSITY_KEY, DESK_PRESETS, DESK_SFX_KEY, DeskSoundEngine,
  loadDeskLayout, saveDeskLayout, type DeskLayout, type DeskPresetId,
} from './desk-utils.js';

const PRESET_ORDER: DeskPresetId[] = ['studio', 'writing', 'workshop', 'compact'];

function DeskApp({ host }: { host: FrontendHost }) {
  const shell = useNexusShell(host);
  const { theme, toggleTheme } = useThemePreference('nexus:desk:theme', 'light');
  const compact = useCompactViewport('(max-width: 860px)');
  const [mobTab, setMobTab] = useState<'chat' | 'work' | 'mem'>('chat');
  const [folioExpanded, setFolioExpanded] = useState(false);

  const [sfxEnabled, setSfxEnabled] = useState<boolean>(() => {
    try { return localStorage.getItem(DESK_SFX_KEY) !== 'off'; } catch { return true; }
  });
  const sound = useMemo(() => new DeskSoundEngine(sfxEnabled), [sfxEnabled]);

  const [density, setDensity] = useState<'airy' | 'compact'>(() => {
    try { return localStorage.getItem(DESK_DENSITY_KEY) === 'compact' ? 'compact' : 'airy'; } catch { return 'airy'; }
  });

  const [preset, setPreset] = useState<DeskPresetId>('studio');
  const [positions, setPositions] = useState<DeskLayout>(() => loadDeskLayout());
  const [arranging, setArranging] = useState(false);
  const [zMap, setZMap] = useState<Record<string, number>>({});
  const topZ = useRef(12);

  const [cam, setCam] = useState({ x: 18, y: 20, scale: 1 });
  const [camGliding, setCamGliding] = useState(false);
  const [panning, setPanning] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [beaconId, setBeaconId] = useState<keyof DeskLayout | null>(null);
  const panOrigin = useRef({ x: 0, y: 0 });
  const [draggingId, setDraggingId] = useState<keyof DeskLayout>();
  const [selectedDeskWork, setSelectedDeskWork] = useState<string>();
  const [threadMarkup, setThreadMarkup] = useState('');
  const worldRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const lampRaf = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.pack = 'nexus-desk';
    return () => { delete document.documentElement.dataset.pack; };
  }, []);

  useEffect(() => {
    try { localStorage.setItem(DESK_SFX_KEY, sfxEnabled ? 'on' : 'off'); } catch { /* optional */ }
  }, [sfxEnabled]);

  useEffect(() => {
    try { localStorage.setItem(DESK_DENSITY_KEY, density); } catch { /* optional */ }
  }, [density]);

  useEffect(() => {
    const onShortcut = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        sound.brassTick();
        setPaletteOpen(v => !v);
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [sound]);

  useEffect(() => {
    if (!folioExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !shell.overlay && !paletteOpen && !document.querySelector('dialog[open]')) {
        setFolioExpanded(false);
        sound.paperDrop();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [folioExpanded, shell.overlay, paletteOpen, sound]);

  const glideCamera = useCallback((next: { x: number; y: number; scale: number }) => {
    setCamGliding(true);
    setCam(next);
    window.setTimeout(() => setCamGliding(false), 440);
  }, []);

  const fitCamera = useCallback((smooth = false) => {
    if (compact) return;
    const s = Math.min(1, (window.innerWidth - 36) / 1456, (window.innerHeight - 66) / 738);
    const scale = Math.max(0.54, Number(s.toFixed(2)));
    const next = {
      scale,
      x: Math.max(24, Math.round((window.innerWidth - 1428 * scale) / 2)),
      y: Math.max(22, Math.round((window.innerHeight - 708 * scale) / 2)),
    };
    if (smooth) glideCamera(next);
    else setCam(next);
  }, [compact, glideCamera]);

  useEffect(() => {
    fitCamera(false);
    const onResize = () => fitCamera(false);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [fitCamera]);

  const applyPreset = useCallback((id: DeskPresetId) => {
    sound.folioUnfurl();
    setPreset(id);
    setArranging(true);
    const target = DESK_PRESETS[id].positions;
    setPositions(target);
    saveDeskLayout(target);
    fitCamera(true);
    shell.notify(`已切换布局：${DESK_PRESETS[id].label}`, 'success');
    window.setTimeout(() => setArranging(false), 540);
  }, [fitCamera, shell, sound]);

  const cyclePreset = useCallback(() => {
    const next = PRESET_ORDER[(PRESET_ORDER.indexOf(preset) + 1) % PRESET_ORDER.length];
    applyPreset(next);
  }, [applyPreset, preset]);

  const hasBusyWork = Boolean(shell.activeRun && isActive(shell.activeRun)) || shell.works.some(w => isActive(w));
  const hasPending = shell.pendingRuns.length > 0;

  const recalcThreads = useCallback(() => {
    if (compact || !worldRef.current) { setThreadMarkup(''); return; }
    const pt = (id: keyof DeskLayout, side: 'left' | 'right' | 'top' | 'bottom') => {
      const el = worldRef.current?.querySelector<HTMLElement>(`[data-desk-id="${id}"]`);
      if (!el) return null;
      const x = el.offsetLeft;
      const y = el.offsetTop;
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (side === 'right') return { x: x + w - 4, y: y + h * 0.42 };
      if (side === 'left') return { x: x + 4, y: y + h * 0.36 };
      if (side === 'top') return { x: x + w / 2, y: y + 2 };
      return { x: x + w / 2, y: y + h - 4 };
    };
    const pendingColor = hasPending ? 'var(--danger)' : 'var(--accent)';
    const links = [
      { a: pt('memory', 'right'), b: pt('folio', 'left'), col: 'var(--accent)', dash: '5 5', sag: -16, flow: false },
      { a: pt('folio', 'right'), b: pt('work', 'left'), col: 'var(--accent)', dash: hasBusyWork ? '8 6' : '', sag: -22, flow: hasBusyWork },
      { a: pt('work', 'bottom'), b: pt('approval', 'top'), col: pendingColor, dash: hasPending ? '8 6' : '', sag: 12, flow: hasPending },
      { a: pt('followup', 'right'), b: pt('folio', 'bottom'), col: 'var(--warning)', dash: '4 6', sag: 34, flow: false },
    ];
    setThreadMarkup(links.filter(l => l.a && l.b).map(l => {
      const mx = (l.a!.x + l.b!.x) / 2;
      const my = (l.a!.y + l.b!.y) / 2 + l.sag;
      const d = `M ${l.a!.x} ${l.a!.y} Q ${mx} ${my} ${l.b!.x} ${l.b!.y}`;
      const ds = `M ${l.a!.x} ${l.a!.y + 7} Q ${mx} ${my + 9} ${l.b!.x} ${l.b!.y + 7}`;
      const cls = l.flow ? 'desk-thread-flow' : 'desk-thread-draw';
      return `<path d="${ds}" fill="none" stroke="rgba(25,18,8,0.14)" stroke-width="2.5" stroke-dasharray="${l.dash}"/>`
        + `<path class="${cls}" d="${d}" fill="none" stroke="${l.col}" stroke-width="${l.flow ? 2.2 : 1.8}" stroke-dasharray="${l.dash}" opacity="0.85"/>`
        + `<circle cx="${l.a!.x}" cy="${l.a!.y}" r="3.6" fill="${l.col}"/>`
        + `<circle cx="${l.b!.x}" cy="${l.b!.y}" r="3.6" fill="${l.col}"/>`;
    }).join(''));
  }, [compact, hasBusyWork, hasPending]);

  useLayoutEffect(() => {
    const id = requestAnimationFrame(recalcThreads);
    return () => cancelAnimationFrame(id);
  }, [recalcThreads, positions, shell.state?.seq, shell.works.length]);

  useEffect(() => {
    if (!arranging) return;
    let raf = 0;
    const tick = () => {
      recalcThreads();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [arranging, recalcThreads]);

  function startDrag(id: keyof DeskLayout, e: ReactPointerEvent<HTMLElement>) {
    if (compact || folioExpanded) return;
    if ((e.target as HTMLElement).closest('button, input, textarea, select, a, summary')) return;
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = positions[id];
    const scale = cam.scale;
    setDraggingId(id);
    setZMap(prev => ({ ...prev, [id]: ++topZ.current }));
    sound.paperLift();
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);

    let latest: DeskLayout = positions;
    const onMove = (ev: PointerEvent) => {
      const nx = orig.x + (ev.clientX - startX) / scale;
      const ny = orig.y + (ev.clientY - startY) / scale;
      setPositions(prev => {
        latest = { ...prev, [id]: { x: nx, y: ny } };
        return latest;
      });
    };
    const onUp = () => {
      setDraggingId(undefined);
      sound.paperDrop();
      saveDeskLayout(latest);
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
  }

  function startPan(e: ReactPointerEvent<HTMLDivElement>) {
    if (compact || folioExpanded || (e.target as HTMLElement).closest('.desk-artifact')) return;
    setCamGliding(false);
    setPanning(true);
    panOrigin.current = { x: e.clientX - cam.x, y: e.clientY - cam.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function movePan(e: ReactPointerEvent<HTMLDivElement>) {
    if (!panning) return;
    setCam(prev => ({ ...prev, x: e.clientX - panOrigin.current.x, y: e.clientY - panOrigin.current.y }));
  }
  function endPan() { setPanning(false); }

  function handleWheel(e: ReactWheelEvent<HTMLDivElement>) {
    if (compact || folioExpanded || !e.ctrlKey) return;
    e.preventDefault();
    const delta = e.deltaY > 0 ? -0.08 : 0.08;
    setCam(c => ({ ...c, scale: Math.max(0.45, Math.min(1.4, Number((c.scale + delta).toFixed(2)))) }));
  }

  function jumpToWorld(wx: number, wy: number) {
    sound.brassTick();
    glideCamera({
      scale: cam.scale,
      x: Math.round(window.innerWidth / 2 - wx * cam.scale),
      y: Math.round(window.innerHeight / 2 - wy * cam.scale),
    });
  }

  function focusArtifact(id: keyof DeskLayout) {
    setFolioExpanded(false);
    setZMap(prev => ({ ...prev, [id]: ++topZ.current }));
    setBeaconId(id);
    window.setTimeout(() => setBeaconId(curr => (curr === id ? null : curr)), 1100);
    const el = worldRef.current?.querySelector<HTMLElement>(`[data-desk-id="${id}"]`);
    const p = positions[id];
    const cx = p.x + (el?.offsetWidth ?? 340) / 2;
    const cy = p.y + (el?.offsetHeight ?? 260) / 2;
    jumpToWorld(cx, cy);
  }

  function handleAmbientLamp(e: ReactPointerEvent<HTMLDivElement>) {
    if (compact || lampRaf.current) return;
    const xPct = Math.max(12, Math.min(88, (e.clientX / Math.max(1, window.innerWidth)) * 100));
    const yPct = Math.max(10, Math.min(86, (e.clientY / Math.max(1, window.innerHeight)) * 100));
    lampRaf.current = requestAnimationFrame(() => {
      lampRaf.current = 0;
      viewportRef.current?.style.setProperty('--lamp-x', `${xPct.toFixed(1)}%`);
      viewportRef.current?.style.setProperty('--lamp-y', `${yPct.toFixed(1)}%`);
    });
  }

  return (
    <DeskBootGate host={host} shell={shell} sound={sound}>
      {state => {
        const entity = state.entity;
        const entityName = entity?.name ?? '主交流';
        const desktop = host.platform === 'desktop';
        const focusedWork = shell.works.find(w => w.id === selectedDeskWork) ?? shell.works[0];
        const subagents = focusedWork ? shell.childRunsOf(focusedWork.id) : [];

        return (
          <div className="desk-root" data-mob={mobTab} data-preset={preset} data-beacon={beaconId || undefined}>
            {!compact && <DeskRulers cam={cam} />}

            <div
              ref={viewportRef}
              className={`desk-viewport${panning ? ' is-panning' : ''}`}
              onPointerDown={startPan}
              onPointerMove={e => { movePan(e); handleAmbientLamp(e); }}
              onPointerUp={endPan}
              onWheel={handleWheel}
              onDoubleClick={e => {
                if (!(e.target as HTMLElement).closest('.desk-artifact')) {
                  sound.brassTick();
                  fitCamera(true);
                }
              }}
            >
              <div
                className={`desk-world${arranging ? ' is-arranging' : ''}${camGliding ? ' is-camera-gliding' : ''}`}
                ref={worldRef}
                style={compact ? undefined : { transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.scale})` }}
              >
                <span className="desk-coord" style={{ left: 28, top: 8 }}>
                  ATELIER DESK // {entityName} · {shortPath(state.settings.workspace)}
                </span>
                <span className="desk-coord" style={{ left: 1170, top: 8 }}>
                  {DESK_PRESETS[preset].label} · SCALE {Math.round(cam.scale * 100)}%
                </span>

                <svg className="desk-threads" dangerouslySetInnerHTML={{ __html: threadMarkup }} />

                <BrassPaperweight
                  host={host}
                  state={state}
                  shell={shell}
                  entity={entity}
                  pos={positions.entity}
                  zIndex={zMap.entity ?? 6}
                  dragging={draggingId === 'entity'}
                  sound={sound}
                  onStartDrag={e => startDrag('entity', e)}
                />

                <LuhmannTray
                  host={host}
                  shell={shell}
                  pos={positions.memory}
                  zIndex={zMap.memory ?? 6}
                  dragging={draggingId === 'memory'}
                  sound={sound}
                  onStartDrag={e => startDrag('memory', e)}
                />

                <SplitFlapClock
                  host={host}
                  shell={shell}
                  pos={positions.followup}
                  zIndex={zMap.followup ?? 6}
                  dragging={draggingId === 'followup'}
                  sound={sound}
                  onStartDrag={e => startDrag('followup', e)}
                />

                <CottonFolio
                  host={host}
                  state={state}
                  shell={shell}
                  entityName={entityName}
                  pos={positions.folio}
                  zIndex={zMap.folio ?? 8}
                  dragging={draggingId === 'folio'}
                  expanded={folioExpanded}
                  density={density}
                  compact={compact}
                  sound={sound}
                  onStartDrag={e => startDrag('folio', e)}
                  onToggleExpand={() => setFolioExpanded(v => !v)}
                  onToggleDensity={() => setDensity(d => (d === 'airy' ? 'compact' : 'airy'))}
                  onSelectWork={setSelectedDeskWork}
                />

                {desktop && (
                  <BlueprintWorkSheet
                    shell={shell}
                    entityName={entityName}
                    focusedWork={focusedWork}
                    subagents={subagents}
                    pos={positions.work}
                    zIndex={zMap.work ?? 7}
                    dragging={draggingId === 'work'}
                    sound={sound}
                    onStartDrag={e => startDrag('work', e)}
                    onSelectWork={setSelectedDeskWork}
                  />
                )}

                <ApprovalOrCrateSheet
                  host={host}
                  state={state}
                  shell={shell}
                  pos={positions.approval}
                  zIndex={zMap.approval ?? 7}
                  dragging={draggingId === 'approval'}
                  sound={sound}
                  onStartDrag={e => startDrag('approval', e)}
                />
              </div>
            </div>

            {/* DESKTOP FLOATING ARCHIVE DOCK */}
            <nav className="desk-hud-bar" aria-label="书案典藏快捷栏">
              <button type="button" className="desk-hud-btn is-search" title="书案速查索引卡 (Ctrl+K)" onClick={() => { sound.brassTick(); setPaletteOpen(true); }}>
                <Search size={13} />速查 <kbd>⌘K</kbd>
              </button>
              <span className="desk-hud-sep" aria-hidden="true" />
              <button type="button" className="desk-hud-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('context'); }}>
                <Layers3 size={14} />上下文
              </button>
              {desktop && (
                <button type="button" className="desk-hud-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('work'); }}>
                  <History size={14} />工坊
                </button>
              )}
              <button type="button" className="desk-hud-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('plugins'); }}>
                <Puzzle size={14} />插件
              </button>
              <button type="button" className="desk-hud-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('settings'); }}>
                <Settings size={14} />设置
              </button>
              <span className="desk-hud-sep" aria-hidden="true" />
              <button type="button" className="desk-hud-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('entities'); }}>
                <Users size={14} />篆刻
              </button>
              {desktop && (
                <button type="button" className="desk-hud-btn" onClick={() => { sound.folioUnfurl(); shell.setOverlay('projects'); }}>
                  <FolderOpen size={14} />卷宗
                </button>
              )}
              {state.notifications.length > 0 && (
                <button type="button" className="desk-hud-btn is-hot" onClick={() => { sound.folioUnfurl(); shell.setOverlay('notifications'); }}>
                  <Bell size={14} />信笺 ({state.notifications.length})
                </button>
              )}
            </nav>

            {/* COMPASS, LAYOUT PRESETS, MINIMAP & AMBIENT CONTROLS */}
            <div className="desk-compass-stack">
              {showMinimap && (
                <DeskMinimap
                  positions={positions}
                  cam={cam}
                  onJump={jumpToWorld}
                  hasPending={hasPending}
                />
              )}
              <div className="desk-compass">
                <button type="button" title={`点击切换桌面布局预设（当前：${DESK_PRESETS[preset].label}）`} onClick={cyclePreset}>
                  <LayoutGrid size={13} /> {DESK_PRESETS[preset].label}
                </button>
                <span className="desk-hud-sep" aria-hidden="true" />
                <button type="button" aria-label="缩小桌面" onClick={() => { sound.brassTick(); setCam(c => ({ ...c, scale: Math.max(0.45, +(c.scale - 0.1).toFixed(2)) })); }}>−</button>
                <span>{Math.round(cam.scale * 100)}%</span>
                <button type="button" aria-label="放大桌面" onClick={() => { sound.brassTick(); setCam(c => ({ ...c, scale: Math.min(1.4, +(c.scale + 0.1).toFixed(2)) })); }}>+</button>
                <button type="button" onClick={() => { sound.brassTick(); fitCamera(true); }}>归位</button>
                <button
                  type="button"
                  className={showMinimap ? 'is-active' : undefined}
                  aria-label="切换书案缩略导航图"
                  title="书案缩略导航图"
                  onClick={() => { sound.brassTick(); setShowMinimap(v => !v); }}
                >
                  <MapIcon size={13} />
                </button>
                <button
                  type="button"
                  aria-label={sfxEnabled ? '关闭纸墨拟真音效' : '开启纸墨拟真音效'}
                  title={sfxEnabled ? '音效：开启' : '音效：静音'}
                  onClick={() => setSfxEnabled(v => !v)}
                >
                  {sfxEnabled ? <Volume2 size={13} /> : <VolumeX size={13} />}
                </button>
                <button type="button" aria-label="切换昼光书案与深夜台灯" title="昼光书案 / 深夜台灯" onClick={() => { sound.flapClick(); toggleTheme(); }}>
                  {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
                </button>
              </div>
            </div>

            {/* ANDROID / MOBILE 4-TAB DECK */}
            <nav className="desk-mobile-nav" aria-label="移动书案切换">
              <button type="button" className={mobTab === 'chat' ? 'is-active' : undefined} onClick={() => setMobTab('chat')}>活页手稿</button>
              <button type="button" className={mobTab === 'work' ? 'is-active' : undefined} onClick={() => setMobTab('work')}>
                工坊{shell.pendingRuns.length ? ` (${shell.pendingRuns.length})` : ''}
              </button>
              <button type="button" className={mobTab === 'mem' ? 'is-active' : undefined} onClick={() => setMobTab('mem')}>记忆挂念</button>
              <button type="button" onClick={() => { sound.folioUnfurl(); shell.setOverlay('settings'); }}>总控</button>
            </nav>

            {/* BESPOKE ARCHIVAL FOLIO DRAWER SYSTEM */}
            <DeskArchivalSheets
              host={host}
              shell={shell}
              sound={sound}
              theme={theme}
              onToggleTheme={toggleTheme}
              onOpenWorkInStage={id => { shell.setWorkId(id); shell.setOverlay(null); }}
            />

            {/* CTRL+K STUDIO INDEX PALETTE */}
            <DeskQuickPalette
              open={paletteOpen}
              host={host}
              state={state}
              shell={shell}
              theme={theme}
              folioExpanded={folioExpanded}
              sound={sound}
              onClose={() => setPaletteOpen(false)}
              onFocusArtifact={focusArtifact}
              onApplyPreset={applyPreset}
              onToggleTheme={toggleTheme}
              onToggleExpand={() => setFolioExpanded(v => !v)}
            />
          </div>
        );
      }}
    </DeskBootGate>
  );
}

export function mount(container: HTMLElement, host: FrontendHost): () => void {
  const root = createRoot(container);
  root.render(<DeskApp host={host} />);
  return () => root.unmount();
}
