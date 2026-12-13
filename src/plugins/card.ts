import type {PluginCard} from './types.js';

export function pluginCard(value: unknown): PluginCard {
  function text(value: unknown) {
    if (typeof value !== 'string' || value.length > 4096) throw new Error('插件卡片文本无效或过长');
    return value;
  }
  if (!value || typeof value !== 'object') throw new Error('插件未返回卡片');
  const {title, text: body, rows = []} = value as PluginCard;
  if (!Array.isArray(rows) || rows.length > 32) throw new Error('插件卡片最多展示 32 行');
  return {title: text(title), ...(body !== undefined ? {text: text(body)} : {}),
    rows: rows.map(row => ({label: text(row?.label), value: text(row?.value)}))};
}
