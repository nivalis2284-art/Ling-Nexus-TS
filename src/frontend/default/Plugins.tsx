import {useRef, useState} from 'react';
import {Blocks, ChevronRight, Upload} from 'lucide-react';
import type {PluginView} from '../../core/types.js';
import {ImportPlugin, PluginDetail, PluginSettings, PluginType, Records} from '../settings/plugins.js';
import {useAction, type PanelProps} from '../settings/shared.js';
import {Tabs, useReplayMotion, useSwap} from './Motion.js';

type Selection = {props: PanelProps; plugin: PluginView};
export function PluginToggle({props, plugin}: Selection) {
  const {busy, call} = useAction(props);
  return <button type="button" className="p2-toggle" role="switch" disabled={busy || !plugin.available}
    aria-label={'启用或停用 ' + plugin.manifest.name} aria-checked={plugin.enabled}
    onClick={() => void call('plugin.enable', {id: plugin.manifest.id, enabled: !plugin.enabled})} />;
}

export function PluginGrid({props, selected, choose, mobile}: {props: PanelProps; selected?: string;
  choose: (id?: string) => void; mobile: boolean}) {
  const [importing, setImporting] = useState(false);
  const plugins = props.state.plugins;
  return <main className="p2-page stagger-wave">
    <div className="p2-intro">
      <div>
        <h1>插件管理</h1>
        <p>已安装 {plugins.length} 个插件 · {plugins.filter(item => item.enabled && item.available).length} 个已启用</p>
      </div>
      <button type="button" className="button primary" onClick={() => setImporting(true)}><Upload size={16} />导入插件</button>
    </div>
    {importing && <ImportPlugin props={props} close={() => setImporting(false)} onInstalled={choose} />}
    {Boolean(plugins.length) && <div className={mobile ? 'p2-menu-list' : 'p2-plugin-grid stagger-grid'}>
      {plugins.map(plugin => {
        const {manifest: m} = plugin;
        const active = selected === m.id;
        if (mobile) {
          return <article key={m.id} className="p2-menu-row p2-plugin-mobile-row">
            <span className="p2-menu-row-ico"><Blocks size={17} /></span>
            <div className="p2-plugin-card-title">
              <button type="button" className="settings-plugin-item" aria-pressed={active} onClick={() => choose(active ? undefined : m.id)}>{m.name}</button>
              <small>{m.id} · {m.version}</small>
            </div>
            <div className="p2-menu-row-end">
              <PluginType plugin={plugin} />
              <span className={'p2-plugin-state' + (plugin.enabled && plugin.available ? ' is-on' : '')}>
                {!plugin.available ? '不可用' : plugin.enabled ? '已启用' : '已停用'}
              </span>
              <ChevronRight size={15} className="p2-menu-row-chev" />
            </div>
          </article>;
        }
        return <article key={m.id} className={'p2-plugin-card' + (active ? ' selected' : '')}>
          <div className="p2-plugin-card-head">
            <span className="p2-menu-row-ico"><Blocks size={18} /></span>
            <div className="p2-plugin-card-title">
              <button type="button" className="settings-plugin-item" aria-pressed={active} onClick={() => choose(active ? undefined : m.id)}>{m.name}</button>
              <small>{m.id} · {m.version}</small>
            </div>
            <PluginToggle props={props} plugin={plugin} />
          </div>
          <p className="p2-plugin-card-desc">{m.pages?.find(item => item.description)?.description ||
            m.commands?.map(c => '/' + c.name).join(' · ') || m.tools?.map(item => item.name).join(' · ') || m.name}</p>
          <div className="p2-plugin-card-foot">
            <PluginType plugin={plugin} />
            <span className="p2-plugin-foot-cta">{!plugin.available ? '当前设备不可用' : active ? '收起详情' : '查看详情 →'}</span>
          </div>
        </article>;
      })}
    </div>}
    {!plugins.length && <div className="wc-empty"><Blocks size={28} /><strong>还没有安装插件。</strong>
      <p>选择可信的 .json 或 .zip 文件，也可直接粘贴插件 JSON。</p></div>}
    <p className="muted">安装前请核对插件来源、联网范围和申请的权限。同 ID 导入会更新插件并保留设置与数据。</p>
  </main>;
}

export function PluginWing({props, plugin, close, mobile}: Selection & {close: () => void; mobile: boolean}) {
  const pages = plugin.manifest.pages ?? [];
  const records = pages.filter(item => item.records);
  const [pageId, setPageId] = useState('');
  const {current: selectedPage, motion: pageMotion} = useSwap(pageId);
  const page = pages.find(item => item.id === selectedPage);
  const [tab, setTab] = useState(mobile || !records.length ? 2 : 0);
  const [count, setCount] = useState<number>();
  const {current, seq, motion} = useSwap(tab, (from, to) => to >= from ? 'forward' : 'back');
  const tabHostRef = useRef<HTMLDivElement>(null);
  useReplayMotion(tabHostRef, seq, true);
  const labels = ['数据记录' + (count === undefined || records.length !== 1 ? '' : ' (' + count + ')'), '插件设置', '概览与权限'];

  return <section className={'plugin-detail settings-form' + (mobile ? ' p2-page' : '')}>
    {!mobile && <div className="settings-row settings-between">
      <div className="settings-row"><strong>{plugin.manifest.name}</strong><PluginType plugin={plugin} /></div>
      <PluginToggle props={props} plugin={plugin} />
    </div>}
    <Tabs active={tab} choose={setTab} label="插件详情分区" options={labels} />
    <div ref={tabHostRef} className={motion}>
      <div hidden={current !== 0} className="settings-form">
        {!records.length && <p className="muted">此插件未提供数据记录页。</p>}
        {records.map(item => <section key={item.id} className="card settings-form"><h3>{item.title}</h3>
          <Records {...{props, plugin, page: item}} count={setCount} /></section>)}
      </div>
      <div hidden={current !== 1} className="card settings-form">
        {!!pages.length && <label className="field"><span>插件页面</span>
          <select value={pageId} onChange={e => setPageId(e.target.value)}>
            <option value="">全部设置</option>
            {pages.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
          </select>
        </label>}
        <div className={pageMotion + ' settings-form'}>
          {page?.description && <p className="muted">{page.description}</p>}
          <PluginSettings {...{props, plugin, page}} />
        </div>
      </div>
      <div hidden={current !== 2}>
        <PluginDetail {...{props, plugin}} overviewOnly onUninstalled={close} />
      </div>
    </div>
  </section>;
}
