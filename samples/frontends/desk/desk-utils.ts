export type DeskPresetId = 'studio' | 'writing' | 'workshop' | 'compact';

export interface ArtifactPos {
  x: number;
  y: number;
}

export type DeskLayout = Record<'entity' | 'memory' | 'followup' | 'folio' | 'work' | 'approval', ArtifactPos>;

export const DESK_LAYOUT_KEY = 'nexus:desk:layout:v2';
export const DESK_SFX_KEY = 'nexus:desk:sfx:v1';
export const DESK_DENSITY_KEY = 'nexus:desk:density:v1';

export const DESK_PRESETS: Record<DeskPresetId, { label: string; hint: string; positions: DeskLayout }> = {
  studio: {
    label: '标准书案',
    hint: '三区平衡排布，总览对谈、记忆与后台实验单',
    positions: {
      entity: { x: 26, y: 20 },
      memory: { x: 24, y: 248 },
      followup: { x: 30, y: 530 },
      folio: { x: 334, y: 20 },
      work: { x: 966, y: 22 },
      approval: { x: 952, y: 334 },
    },
  },
  writing: {
    label: '沉浸稿纸',
    hint: '中央活页稿居中舒展，四周物件退居两翼',
    positions: {
      entity: { x: 18, y: 24 },
      memory: { x: 18, y: 256 },
      followup: { x: 18, y: 540 },
      folio: { x: 350, y: 18 },
      work: { x: 1018, y: 28 },
      approval: { x: 1018, y: 368 },
    },
  },
  workshop: {
    label: '工坊联审',
    hint: '对谈稿、实验单与裁决签并列，适合密集研发审阅',
    positions: {
      entity: { x: 24, y: 20 },
      memory: { x: 24, y: 246 },
      followup: { x: 24, y: 526 },
      folio: { x: 330, y: 20 },
      work: { x: 944, y: 20 },
      approval: { x: 944, y: 320 },
    },
  },
  compact: {
    label: '紧凑俯瞰',
    hint: '高密度平铺排布，适合笔记本单屏一览无余',
    positions: {
      entity: { x: 20, y: 18 },
      memory: { x: 20, y: 242 },
      followup: { x: 20, y: 518 },
      folio: { x: 318, y: 18 },
      work: { x: 928, y: 18 },
      approval: { x: 928, y: 318 },
    },
  },
};

export function loadDeskLayout(): DeskLayout {
  try {
    const raw = localStorage.getItem(DESK_LAYOUT_KEY);
    if (!raw) return DESK_PRESETS.studio.positions;
    const parsed = JSON.parse(raw) as Partial<DeskLayout>;
    const base = DESK_PRESETS.studio.positions;
    const keys: (keyof DeskLayout)[] = ['entity', 'memory', 'followup', 'folio', 'work', 'approval'];
    const result = { ...base };
    for (const key of keys) {
      const item = parsed[key];
      if (item && typeof item.x === 'number' && typeof item.y === 'number' && Number.isFinite(item.x) && Number.isFinite(item.y)) {
        result[key] = {
          x: Math.max(-240, Math.min(1800, item.x)),
          y: Math.max(-80, Math.min(1100, item.y)),
        };
      }
    }
    return result;
  } catch {
    return DESK_PRESETS.studio.positions;
  }
}

export function saveDeskLayout(layout: DeskLayout): void {
  try {
    localStorage.setItem(DESK_LAYOUT_KEY, JSON.stringify(layout));
  } catch { /* Storage optional. */ }
}

export const ARCHIVAL_PIGMENTS = [
  { name: '松烟绿', hex: '#1f5c4a', desc: '沉稳书斋青黛' },
  { name: '雾岚蓝', hex: '#486888', desc: '冷静工程蓝图' },
  { name: '朱砂印', hex: '#b33829', desc: '赤印丹砂批注' },
  { name: '琥珀赭', hex: '#9b6b32', desc: '暖光黄铜古卷' },
  { name: '紫檀绛', hex: '#7b5272', desc: '典雅紫檀徽记' },
  { name: '竹影灰', hex: '#5b676e', desc: '极简墨石铅灰' },
] as const;

/* Subtle, CSP-safe procedural Web Audio tactile SFX (never external files) */
let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
  const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    try { sharedAudioCtx = new Ctor(); } catch { return null; }
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export class DeskSoundEngine {
  enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  private tone(freqStart: number, freqEnd: number, duration: number, gainPeak: number, type: OscillatorType = 'triangle') {
    if (!this.enabled) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freqStart, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), now + duration);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.01);
  }

  private noiseBurst(duration: number, filterFreq: number, gainPeak: number) {
    if (!this.enabled) return;
    const ctx = getAudioContext();
    if (!ctx) return;
    const now = ctx.currentTime;
    const length = Math.max(1, Math.floor(ctx.sampleRate * duration));
    const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (length * 0.42));
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(filterFreq, now);
    filter.Q.setValueAtTime(1.4, now);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(gainPeak, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
  }

  paperLift() {
    this.noiseBurst(0.055, 1900, 0.025);
    this.tone(420, 580, 0.035, 0.012, 'sine');
  }

  paperDrop() {
    this.tone(195, 92, 0.055, 0.032, 'triangle');
    this.noiseBurst(0.04, 850, 0.018);
  }

  flapClick() {
    this.noiseBurst(0.032, 2400, 0.03);
    this.tone(860, 290, 0.038, 0.026, 'square');
  }

  waxStamp() {
    this.tone(155, 62, 0.09, 0.05, 'triangle');
    this.noiseBurst(0.06, 620, 0.028);
  }

  folioUnfurl() {
    this.noiseBurst(0.07, 1350, 0.022);
    this.tone(330, 490, 0.06, 0.014, 'sine');
  }

  brassTick() {
    this.tone(1120, 740, 0.022, 0.016, 'triangle');
  }
}
