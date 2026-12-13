import {readFile} from 'node:fs/promises';

export async function frontendNotices() {
  const notices = await Promise.all([
    ['dompurify', 'LICENSE', 'LICENSE-MPL'],
    ['fflate', 'LICENSE'],
    ['highlight.js', 'LICENSE'],
    ['lucide-react', 'LICENSE'],
    ['marked', 'LICENSE'],
    ['react', 'LICENSE'],
    ['react-dom', 'LICENSE'],
    ['scheduler', 'LICENSE'],
  ].flatMap(([name, ...files]) => files.map(async file => {
    const contents = await readFile(new URL(`../node_modules/${name}/${file}`, import.meta.url), 'utf8');
    return `--- ${name}/${file} ---\n${contents}`;
  })));
  return notices.join('\n\n');
}
