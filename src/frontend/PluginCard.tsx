import {pluginCard} from '../plugins/card.js';

export function PluginCard({value}: {value: unknown}) {
  let card;
  try { card = pluginCard(value); }
  catch { return <p role="alert">插件返回的卡片格式无效。</p>; }
  return <section className="settings-inset plugin-view" aria-label={card.title}>
    <h3>{card.title}</h3>
    {card.text && <p>{card.text}</p>}
    {card.rows?.map((row, index) => <p key={index}><strong>{row.label}</strong>　{row.value}</p>)}
  </section>;
}
