import {createContext, useContext, useLayoutEffect, useRef, type ReactNode} from 'react';
import {X} from 'lucide-react';

const DialogDismissContext = createContext<(() => void) | undefined>(undefined);

export function useDialogDismiss(fallback?: () => void) {
  const dismiss = useContext(DialogDismissContext);
  return dismiss ?? fallback;
}

export function dismissDialog(node: HTMLDialogElement | null, close?: () => void) {
  if (!close || !node || node.classList.contains('leave')) return;
  if (!document.querySelector('.shell') || matchMedia('(prefers-reduced-motion: reduce)').matches) return close();
  node.classList.add('leave');
  setTimeout(() => { if (node.isConnected) close(); }, 240);
}

export function Dialog({title, close, children}: {title: string; close?: () => void; children: ReactNode}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => { ref.current?.showModal(); }, []);
  const dismiss = () => dismissDialog(ref.current, close);
  return <dialog ref={ref} className="workbench-dialog" aria-label={title} onCancel={event => { event.preventDefault(); dismiss(); }}
    onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
    <DialogDismissContext.Provider value={close ? dismiss : undefined}>
      <section className="workbench-dialog-inner">
        <div className="workbench-dialog-head">
          <h2>{title}</h2>
          <button type="button" disabled={!close} className="icon-button" aria-label="关闭" title="关闭" onClick={dismiss}><X size={18} /></button>
        </div>
        {children}
      </section>
    </DialogDismissContext.Provider>
  </dialog>;
}
