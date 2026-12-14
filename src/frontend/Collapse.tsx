import {useRef, type ReactNode} from 'react';
import {usePresence} from './conversation/shared.js';

// Smooth CSS grid-template-rows (0fr <-> 1fr) collapse wrapper.
// Inside .shell, retains its last open content during the exit transition so
// parent cards shrink smoothly instead of snapping; outside .shell (sample
// packs / fast unit tests), unmounts immediately.
export function Collapse({open, children, exitMs = 390, className = '', innerClassName = ''}: {
  open: boolean; children: ReactNode; exitMs?: number; className?: string; innerClassName?: string;
}) {
  const {mounted, shown} = usePresence(open, exitMs);
  const snapshot = useRef<ReactNode>(null);
  if (open) snapshot.current = children;
  if (!mounted) {
    snapshot.current = null;
    return null;
  }
  const content = open ? children : snapshot.current;
  return <div className={`accordion-body${shown ? ' open' : ''}${className ? ' ' + className : ''}`} inert={!open || undefined}>
    <div className="accordion-inner">
      {innerClassName ? <div className={innerClassName}>{content}</div> : content}
    </div>
  </div>;
}
