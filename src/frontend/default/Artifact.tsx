import type {FrontendHost} from '../../frontend-host/types.js';
import {readUpload} from '../conversation/Composer.js';
import {useState} from 'react';
import {Markdown, type Artifact} from '../conversation/MarkdownView.js';
import {copyText} from '../conversation/markdown.js';

export function ArtifactView({artifact, host, notify}: {host: FrontendHost; artifact: Artifact; notify: (s:string,k?:'error'|'success')=>void}) {
  const [wrap,setWrap] = useState(false);
  const [source,setSource] = useState(false);
  const {title, content, kind} = artifact;
  return <section className="artifact-panel">
    <h2>{title}</h2>
    <div className="actions">
      {kind === 'markdown' && <button className="button" onClick={() => setSource(!source)}>{source ? '预览':'源码'}</button>}
      {(kind === 'code' || source) && <button className="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>自动换行</button>}
      <button className="button" onClick={async e => {
        try {await copyText(content, e.currentTarget); notify('已复制');} catch {notify('复制失败','error');}
      }}>复制</button>
      <button className="button" onClick={async () => {
        const link = document.createElement('a');
        link.download = title.replace(/[\\/:*?"<>|]/g,'_') + (kind === 'markdown' ? '.md' : '.txt');
        const file = new File([content],link.download,{type:'text/plain'});
        if (host.platform === 'android') {
          try {
            const result = await host.channel.call<{cancelled:boolean}>('attachment.export',await readUpload(file));
            if (!result.cancelled) notify('文件已保存');
          } catch (error) {notify(String(error),'error');}
          return;
        }
        link.href = URL.createObjectURL(file);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href),30000);
      }}>下载</button>
    </div>
    {kind === 'markdown' && !source ? <Markdown text={content}/> :
      <div className="artifact-source"><pre style={{whiteSpace: wrap ? 'pre-wrap':'pre'}}><code>{content}</code></pre></div>}
  </section>;
}
