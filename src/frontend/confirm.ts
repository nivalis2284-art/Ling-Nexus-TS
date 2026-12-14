const nativeConfirm = typeof window !== 'undefined' ? window.confirm : undefined;

export function confirmAction(message: string): boolean | Promise<boolean> {
  // Respect explicit window.confirm mocks in automated tests; otherwise use our animated dialog inside .shell (desktop + mobile).
  if (typeof document === 'undefined' || !document.querySelector('.shell')) return window.confirm(message);
  if (window.confirm !== nativeConfirm && !document.querySelector('.shell[data-compact]')) return window.confirm(message);

  return new Promise(resolve => {
    const dialog = document.createElement('dialog');
    dialog.className = 'workbench-dialog confirm-dialog';
    dialog.setAttribute('aria-label', '请确认');

    const body = document.createElement('section');
    body.className = 'workbench-dialog-inner';

    const head = document.createElement('div');
    head.className = 'workbench-dialog-head';
    const heading = document.createElement('h2');
    heading.textContent = '请确认';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-button';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
    head.append(heading, closeBtn);

    const question = document.createElement('p');
    question.className = 'confirm-dialog-message';
    question.textContent = message;
    question.style.whiteSpace = 'pre-wrap';

    const actions = document.createElement('div');
    actions.className = 'actions confirm-dialog-actions';

    function finish(result: boolean) {
      if (dialog.classList.contains('leave')) return;
      dialog.classList.add('leave');
      setTimeout(() => {
        if (dialog.open) dialog.close();
        dialog.remove();
        resolve(result);
      }, matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : matchMedia('(max-width: 860px)').matches ? 280 : 225);
    }

    closeBtn.onclick = () => finish(false);
    for (const ok of [false, true]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = ok ? '确认' : '取消';
      button.className = ok ? 'button primary' : 'button';
      button.onclick = () => finish(ok);
      actions.append(button);
    }

    dialog.oncancel = e => { e.preventDefault(); finish(false); };
    dialog.onclick = e => { if (e.target === dialog) finish(false); };
    body.append(head, question, actions);
    dialog.append(body);
    document.body.append(dialog);
    dialog.showModal();
  });
}
