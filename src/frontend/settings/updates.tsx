import {useEffect, useRef, useState} from 'react';
import {CheckCircle2, Download, RefreshCw} from 'lucide-react';
import type {Channel} from '../../core/types.js';
import type {UpdateInfo} from '../../core/updates.js';
import {Dialog, useDialogDismiss} from '../Dialog.js';
import {Markdown} from '../conversation/MarkdownView.js';

type Phase = 'closed' | 'checking' | 'ready' | 'downloading' | 'installing' | 'failed';

export function UpdateButton({channel}: {channel: Channel}) {
  const [phase, setPhase] = useState<Phase>('closed');
  const [info, setInfo] = useState<UpdateInfo>();
  const [error, setError] = useState('');
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);

  function close() {
    current.current?.abort();
    setPhase('closed');
  }

  async function run(offer?: UpdateInfo) {
    const operation = new AbortController();
    current.current = operation;
    const {signal} = operation;
    setError('');
    setInfo(offer);
    setPhase(offer ? 'downloading' : 'checking');
    try {
      if (!offer) {
        const release = await channel.call<UpdateInfo>('update.check', {}, signal);
        if (signal.aborted) return;
        setInfo(release);
        setPhase('ready');
        return;
      }
      const {version} = offer;
      const {sha256} = await channel.call<{sha256: string}>('update.download', {version}, signal);
      if (signal.aborted) return;
      setPhase('installing');
      await channel.call('update.install', {version, sha256});
      if (offer.target === 'android') setPhase('ready');
    } catch (reason) {
      if (signal.aborted) return;
      setError(reason instanceof TypeError ? '无法连接更新服务，请检查网络后重试。'
        : reason instanceof Error ? reason.message : '更新失败，请稍后重试。');
      setPhase('failed');
    }
  }

  const busy = phase === 'checking' || phase === 'downloading';
  const installing = phase === 'installing';
  return <>
    <button type="button" className="button small plain muted" onClick={() => void run()} aria-haspopup="dialog">
      <RefreshCw size={15} />检查更新
    </button>
    {phase !== 'closed' && <Dialog title="检查更新" close={installing ? undefined : close}>
      <div role="status" className="stack">
        {phase === 'checking' && <p>正在查询 GitHub Releases…</p>}
        {info && <>
          {info.available ? <h3>发现新版本 v{info.version}</h3>
            : <h3 className="row"><CheckCircle2 size={18} />当前已是最新版本</h3>}
          <p className="muted">当前版本 v{info.current}</p>
        </>}
        {phase === 'downloading' && <p>正在下载并校验安装包（SHA-256）…</p>}
        {installing && <p>校验通过，正在检查运行状态并准备安装…</p>}
      </div>
      {info?.available && !busy && !installing && <>
        <div className="update-notes"><Markdown text={info.notes || '本次发布暂无更新说明。'} /></div>
        {info.target === 'source' ? <p className="muted">当前以源码运行，请前往发行页查看更新。本地源码不会被修改。</p>
          : <p className="muted">{info.target === 'windows' ? '校验通过后将退出 Nexus 并启动安装程序。' : '校验通过后，请在系统弹窗中确认安装。'}</p>}
        <a href={info.page} target="_blank" rel="noopener noreferrer">查看 GitHub 发行页</a>
      </>}
      {(error || info?.problem) && <p role="alert" className="error-text">{error || info?.problem}</p>}
      {!installing && <div className="actions">
        {phase === 'ready' && info?.available && info.target !== 'source' && !info.problem &&
          <button type="button" className="button primary" onClick={() => void run(info)}><Download size={16} />一键下载并更新</button>}
        {phase === 'failed' && <button type="button" className="button primary" onClick={() => void run()}>重新检查</button>}
        <UpdateCloseButton label={busy ? '取消' : '完成'} fallback={close} />
      </div>}
    </Dialog>}
  </>;
}

function UpdateCloseButton({label, fallback}: {label: string; fallback: () => void}) {
  const dismiss = useDialogDismiss(fallback);
  return <button type="button" className="button" onClick={dismiss}>{label}</button>;
}
