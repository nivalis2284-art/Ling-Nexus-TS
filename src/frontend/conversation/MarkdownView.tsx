import { useLayoutEffect, useRef } from 'react';
import { updateMarkdown } from './markdown.js';

export type Artifact = { title: string; content: string; language?: string; kind: 'code' | 'markdown' };

export function Markdown({text, onArtifact}: {text: string; onArtifact?: (artifact: Artifact) => void}) {
  const body = useRef<HTMLDivElement>(null);
  const artifactHandler = useRef(onArtifact);
  artifactHandler.current = onArtifact;

  useLayoutEffect(() => {
    if (!body.current) return;
    updateMarkdown(body.current, text);
    if (!artifactHandler.current) return;
    for (const block of body.current.querySelectorAll<HTMLElement>('.markdown-code-block')) {
      if (block.querySelector('.conversation-artifact-open')) continue;
      const head = block.querySelector('.markdown-code-head');
      if (!head) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button small plain conversation-artifact-open';
      button.textContent = '在侧栏打开';
      button.setAttribute('aria-label', '在产物面板打开代码');
      button.addEventListener('click', () => {
        const code = block.querySelector<HTMLElement>('pre > code');
        if (!code) return;
        const language = [...code.classList].find(name => name.startsWith('language-'))?.slice(9);
        artifactHandler.current?.({kind: 'code', title: language ? `${language} 代码` : '代码', content: code.textContent ?? '', language});
      });
      head.append(button);
    }
  }, [text]);

  return <div ref={body} className="conversation-markdown" />;
}
