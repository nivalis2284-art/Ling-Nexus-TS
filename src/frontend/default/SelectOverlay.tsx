import {useEffect, useLayoutEffect, useRef, useState, type CSSProperties} from 'react';
import {Check, X} from 'lucide-react';
import {dismissDialog} from '../Dialog.js';

interface SelectItem {
  kind: 'group' | 'option';
  label: string;
  value?: string;
  disabled?: boolean;
  index?: number;
}

interface ActiveSelect {
  id: number;
  element: HTMLSelectElement;
  title: string;
  value: string;
  items: SelectItem[];
  compact: boolean;
  position: CSSProperties;
  above: boolean;
  keyboard: boolean;
}

function resolveSelect(target: EventTarget | null): HTMLSelectElement | null {
  if (!(target instanceof Element)) return null;
  let select: HTMLSelectElement | null = null;
  if (target instanceof HTMLSelectElement) {
    select = target;
  } else {
    const label = target.closest('label');
    if (label?.control instanceof HTMLSelectElement && !target.closest('button, a, input, textarea')) {
      select = label.control;
    }
  }
  if (!select || select.disabled || select.multiple || select.size > 1) return null;
  if (!select.closest('.shell, .workbench-dialog, .conversation-modal')) return null;
  return select;
}

function readTitle(select: HTMLSelectElement): string {
  const aria = select.getAttribute('aria-label')?.trim();
  if (aria) return aria;
  const label = select.closest('label');
  const span = label?.querySelector('span');
  if (span?.textContent?.trim()) return span.textContent.trim();
  return '选择选项';
}

function readItems(select: HTMLSelectElement): SelectItem[] {
  const items: SelectItem[] = [];
  let optionIndex = 0;
  for (const child of Array.from(select.children)) {
    if (child instanceof HTMLOptGroupElement) {
      if (child.label) items.push({kind: 'group', label: child.label});
      for (const opt of Array.from(child.children)) {
        if (opt instanceof HTMLOptionElement && !opt.hidden) {
          items.push({kind: 'option', label: opt.textContent?.trim() || opt.label || opt.value, value: opt.value, disabled: child.disabled || opt.disabled, index: optionIndex++});
        }
      }
    } else if (child instanceof HTMLOptionElement && !child.hidden) {
      items.push({kind: 'option', label: child.textContent?.trim() || child.label || child.value, value: child.value, disabled: optDisabled(child), index: optionIndex++});
    }
  }
  return items;
}

function optDisabled(option: HTMLOptionElement): boolean {
  return option.disabled;
}

function computePosition(select: HTMLSelectElement): {position: CSSProperties; above: boolean} {
  const rect = select.getBoundingClientRect();
  const width = Math.min(Math.max(rect.width, 210), Math.min(440, window.innerWidth - 24));
  const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
  const spaceBelow = window.innerHeight - rect.bottom - 14;
  const spaceAbove = rect.top - 14;
  const above = spaceBelow < 220 && spaceAbove > spaceBelow;
  if (above) {
    return {
      above: true,
      position: {left, bottom: window.innerHeight - rect.top + 6, top: 'auto', width, maxHeight: Math.min(340, Math.max(120, spaceAbove))},
    };
  }
  return {
    above: false,
    position: {left, top: rect.bottom + 6, bottom: 'auto', width, maxHeight: Math.min(340, Math.max(120, spaceBelow))},
  };
}

export function SelectOverlay() {
  const [active, setActive] = useState<ActiveSelect | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const openedAtRef = useRef(0);
  const pickTimerRef = useRef<number | undefined>(undefined);
  const sessionIdRef = useRef(0);
  const closingRef = useRef(false);
  const activeRef = useRef<ActiveSelect | null>(null);
  activeRef.current = active;

  useEffect(() => {
    const openFor = (select: HTMLSelectElement, keyboard = false) => {
      window.clearTimeout(pickTimerRef.current);
      closingRef.current = false;
      const compact = matchMedia('(max-width: 860px)').matches;
      const {position, above} = compact ? {position: {}, above: false} : computePosition(select);
      openedAtRef.current = performance.now();
      sessionIdRef.current += 1;
      setActive({
        id: sessionIdRef.current,
        element: select,
        title: readTitle(select),
        value: select.value,
        items: readItems(select),
        compact,
        position,
        above,
        keyboard,
      });
    };

    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) return;
      const select = resolveSelect(event.target);
      if (!select) return;
      event.preventDefault();
    };

    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey) return;
      const select = resolveSelect(event.target);
      if (!select) return;
      event.preventDefault();
      event.stopPropagation();
      openFor(select);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.target instanceof HTMLSelectElement)) return;
      if (!['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
      const select = resolveSelect(event.target);
      if (!select) return;
      event.preventDefault();
      openFor(select, true);
    };

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(pickTimerRef.current);
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  const activeId = active?.id ?? 0;

  useLayoutEffect(() => {
    const current = activeRef.current;
    if (!activeId || !current) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const target = current.element;
    target.dataset.selectOpen = 'true';
    if (!dialog.open) dialog.showModal();
    const selected = listRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    selected?.scrollIntoView({block: 'nearest'});
    (selected ?? listRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus({preventScroll: true});
    const syncPosition = () => {
      if (closingRef.current) return;
      if (!target.isConnected || matchMedia('(max-width: 860px)').matches) {
        delete target.dataset.selectOpen;
        if (dialog.open) dialog.close();
        setActive(null);
        return;
      }
      const next = computePosition(target);
      setActive(prev => prev && prev.id === current.id ? {...prev, position: next.position, above: next.above} : prev);
    };
    const onScroll = (event: Event) => {
      const node = event.target as Node | null;
      if (node && (listRef.current?.contains(node) || dialogRef.current?.contains(node))) return;
      syncPosition();
    };
    if (!current.compact) {
      window.addEventListener('resize', syncPosition);
      document.addEventListener('scroll', onScroll, true);
    }
    return () => {
      if (!current.compact) {
        window.removeEventListener('resize', syncPosition);
        document.removeEventListener('scroll', onScroll, true);
      }
      delete target.dataset.selectOpen;
      if (dialog.open) dialog.close();
    };
  }, [activeId]);

  if (!active) return null;

  const close = (restoreDesktopFocus = false) => {
    if (closingRef.current) return;
    closingRef.current = true;
    window.clearTimeout(pickTimerRef.current);
    const target = active.element;
    const compact = active.compact;
    delete target.dataset.selectOpen;
    dismissDialog(dialogRef.current, () => {
      closingRef.current = false;
      setActive(null);
      if (restoreDesktopFocus && !compact && target.isConnected) {
        requestAnimationFrame(() => target.focus({preventScroll: true}));
      }
    });
  };

  const choose = (nextValue: string) => {
    if (closingRef.current) return;
    window.clearTimeout(pickTimerRef.current);
    const target = active.element;
    const changed = target.isConnected && target.value !== nextValue;
    if (changed) {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      if (setter) setter.call(target, nextValue);
      else target.value = nextValue;
      target.dispatchEvent(new Event('change', {bubbles: true}));
      setActive(current => current ? {...current, value: nextValue} : null);
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        close(true);
      } else {
        pickTimerRef.current = window.setTimeout(() => close(true), 90);
      }
      return;
    }
    close(true);
  };

  const onListKeyDown = (event: React.KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const options = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button.select-option:not(:disabled)') ?? []);
    if (!options.length) return;
    event.preventDefault();
    const currentIndex = options.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (event.key === 'ArrowDown') next = currentIndex < 0 ? 0 : (currentIndex + 1) % options.length;
    else if (event.key === 'ArrowUp') next = currentIndex < 0 ? options.length - 1 : (currentIndex - 1 + options.length) % options.length;
    else if (event.key === 'End') next = options.length - 1;
    options[next]?.focus();
  };

  return <dialog
    ref={dialogRef}
    className={active.compact ? 'workbench-dialog select-sheet' : 'select-popover' + (active.above ? ' is-above' : '')}
    style={active.compact ? undefined : active.position}
    aria-label={active.title}
    aria-modal="true"
    onCancel={event => { event.preventDefault(); close(true); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      if (performance.now() - openedAtRef.current < 120) return;
      close(true);
    }}
  >
    <section className={active.compact ? 'workbench-dialog-inner select-sheet-inner' : 'select-popover-inner'}>
      {active.compact && <div className="workbench-dialog-head">
        <h2>{active.title}</h2>
        <button type="button" className="icon-button" aria-label="关闭" onClick={() => close()}><X size={18} /></button>
      </div>}
      <div ref={listRef} className="select-option-list" role="listbox" aria-label={active.title} onKeyDown={onListKeyDown}>
        {active.items.map((item, idx) => item.kind === 'group'
          ? <div key={'g-' + idx} className="select-group-label" role="presentation">{item.label}</div>
          : <button
              key={'o-' + idx + '-' + item.value}
              type="button"
              role="option"
              className="select-option"
              disabled={item.disabled}
              aria-selected={item.value === active.value}
              onClick={() => choose(item.value ?? '')}
            >
              <span className="select-option-label">{item.label}</span>
              {item.value === active.value && <Check size={16} className="select-option-check" aria-hidden="true" />}
            </button>)}
      </div>
    </section>
  </dialog>;
}
