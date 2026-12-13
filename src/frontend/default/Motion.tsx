import {useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject} from 'react';

export type SwapDir = 'fade' | 'forward' | 'back';

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

// Bidirectional leave -> enter transition hook with directional classes and race protection.
export function useSwap<T>(
  target: T,
  directionOf?: (from: T, to: T) => SwapDir,
  outMs = 240,
) {
  const [state, setState] = useState<{current: T; dir: SwapDir; seq: number}>({current: target, dir: 'fade', seq: 0});
  const leaving = state.current !== target;
  const pendingDir = leaving ? (directionOf ? directionOf(state.current, target) : 'fade') : state.dir;

  useLayoutEffect(() => {
    if (!leaving) return;
    const dir = directionOf ? directionOf(state.current, target) : 'fade';
    if (reducedMotion() || state.current == null) {
      setState(prev => ({current: target, dir, seq: prev.seq + 1}));
      return;
    }
    const timer = window.setTimeout(() => {
      setState(prev => ({current: target, dir, seq: prev.seq + 1}));
    }, outMs);
    return () => clearTimeout(timer);
  }, [target, state.current, leaving, outMs]);

  const motion = leaving
    ? `swap-leave swap-leave-${pendingDir}`
    : state.seq > 0 ? `swap-enter swap-enter-${state.dir}` : '';

  return {current: state.current, leaving, dir: pendingDir, seq: state.seq, motion};
}

// Re-triggers CSS entrance animation on persistent surfaces (e.g. Conversation) without remounting state.
export function useReplayMotion(ref: RefObject<HTMLElement | null>, seq: number, active: boolean) {
  const last = useRef(seq);
  useLayoutEffect(() => {
    if (!active || last.current === seq || reducedMotion()) {
      last.current = seq;
      return;
    }
    last.current = seq;
    const node = ref.current;
    if (!node) return;
    node.style.animation = 'none';
    void node.offsetWidth;
    node.style.animation = '';
  }, [ref, seq, active]);
}

// Presence lifecycle allowing smooth CSS exit transitions before unmounting from DOM.
export function usePresence(open: boolean, exitMs = 300) {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);

  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      if (reducedMotion()) {
        setShown(true);
        return;
      }
      let frame2 = 0;
      const frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(frame1);
        cancelAnimationFrame(frame2);
      };
    }
    setShown(false);
    if (!mounted) return;
    if (reducedMotion() || exitMs <= 0) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);

  return {mounted, shown};
}

export function Slider({vertical = false, activeKey}: {vertical?: boolean; activeKey?: string | number}) {
  const ref = useRef<HTMLSpanElement>(null);
  const initialized = useRef(false);

  const measure = useRef<(snap?: boolean) => void>(() => {});
  measure.current = (snap = false) => {
    const pill = ref.current;
    const track = pill?.parentElement;
    if (!pill || !track) return;
    const active = track.querySelector<HTMLElement>('[aria-current="page"], [aria-pressed="true"]');
    if (!active || !active.offsetWidth || !active.offsetHeight) {
      pill.classList.remove('ready');
      return;
    }
    const shouldSnap = snap || !initialized.current;
    if (shouldSnap) pill.classList.add('no-anim');
    if (vertical) {
      const delta = Math.round(active.getBoundingClientRect().top - track.getBoundingClientRect().top + track.scrollTop);
      pill.style.transform = `translateY(${delta}px)`;
      pill.style.height = `${Math.round(active.offsetHeight)}px`;
    } else {
      pill.style.width = `${active.offsetWidth}px`;
      pill.style.transform = `translateX(${active.offsetLeft}px)`;
    }
    if (shouldSnap) {
      void pill.offsetWidth;
      pill.classList.remove('no-anim');
      initialized.current = true;
    }
    pill.classList.add('ready');
  };

  useLayoutEffect(() => {
    measure.current(false);
  }, [activeKey, vertical]);

  useEffect(() => {
    const track = ref.current?.parentElement;
    if (!track || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure.current(false));
    observer.observe(track);
    track.querySelectorAll('button').forEach(btn => observer.observe(btn));
    return () => observer.disconnect();
  }, [vertical]);

  return <span aria-hidden ref={ref} className={vertical ? 'nav-active-pill no-anim' : 'sliding-pill no-anim'} />;
}

export function Tabs({options, active, choose, label}: {options: ReactNode[]; active: number; choose: (index: number) => void; label: string}) {
  return <div className="seg-bar has-slider" aria-label={label}><Slider activeKey={active} />
    {options.map((name, index) => <button key={index} type="button" aria-pressed={index === active}
      onClick={() => choose(index)}>{name}</button>)}
  </div>;
}

export function Mark({size = 20}: {size?: number}) {
  return <img src="./k1.svg" width={size} height={size} alt="" className="brand-k1-mark" />;
}
