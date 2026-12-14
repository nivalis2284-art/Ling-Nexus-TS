import {useRef, useState} from 'react';
import {ArrowLeft, Boxes, ChevronRight, Database, Folder, Monitor, Plug, Server, Shield, SlidersHorizontal, PanelLeft} from 'lucide-react';
import manifest from '../../../package.json' with {type: 'json'};
import {Providers} from '../settings/providers.js';
import {RuntimeSettings, PermissionRules, Projects} from '../settings/runtime.js';
import {McpSettings, Skills} from '../settings/integrations.js';
import {FrontendPacks, LocalData} from '../settings/storage.js';
import {UpdateButton} from '../settings/updates.js';
import type {PanelProps} from '../settings/shared.js';
import '../settings/settings.css';
import {Mark, Slider, Tabs, useReplayMotion, useSwap} from './Motion.js';

export type Theme = 'light' | 'dark' | 'system';
const sections = [
  {title:'服务商与模型', Icon:Server, group:'基础与智能', Body:Providers},
  {title:'运行', Icon:SlidersHorizontal, group:'基础与智能', Body:RuntimeSettings},
  {title:'权限', Icon:Shield, group:'基础与智能', Body:PermissionRules},
  {title:'项目', Icon:Folder, group:'工作区与扩展', Body:Projects, desktop:true},
  {title:'MCP 服务', Icon:Plug, group:'工作区与扩展', Body:McpSettings, desktop:true},
  {title:'技能', Icon:Boxes, group:'工作区与扩展', Body:Skills},
  {title:'界面', Icon:Monitor, group:'应用与数据', Body:FrontendPacks},
  {title:'本地数据', Icon:Database, group:'应用与数据', Body:LocalData},
];
const sectionIndex = new Map(sections.map((item, index) => [item.title, index]));
const themes: Theme[] = ['light','dark','system'];

function UpdateCard({props, mobile}: {props: PanelProps; mobile?: boolean}) {
  return <div className={'rail-update-card' + (mobile ? ' is-mobile' : '')}>
    <div className="rail-update-meta">
      <span className="rail-update-brand"><Mark size={mobile ? 18 : 17} /><strong>Ling Nexus</strong></span>
      <span className="rail-update-ver">v{manifest.version}</span>
    </div>
    <UpdateButton channel={props.host.channel} />
  </div>;
}

export function SettingsMenu({props, mobile, back, selected, select, collapse}: {
  props: PanelProps; mobile?: boolean; back: () => void; selected: string; select: (title: string) => void; collapse?: () => void;
}) {
  const choices = sections.filter(item => !item.desktop || props.host.platform === 'desktop');
  const groups = [...new Set(choices.map(item => item.group))];
  if (mobile) {
    return <main className="p2-page p2-mobile-menu stagger-wave">
      <nav className="settings-navigation p2-mobile-menu" aria-label="设置分区">
        {groups.map(group => <section key={group} className="p2-menu-group">
          <div className="p2-menu-group-label">{group}</div>
          <div className="p2-menu-list">
            {choices.filter(item => item.group === group).map(({title, Icon}) =>
              <button key={title} type="button" className="p2-menu-row" onClick={() => select(title)}>
                <span className="p2-menu-row-ico"><Icon size={16} /></span>
                <span className="p2-menu-row-meta">{title}</span>
                <ChevronRight size={16} className="p2-menu-row-chev" />
              </button>)}
          </div>
        </section>)}
      </nav>
      <UpdateCard props={props} mobile />
    </main>;
  }
  return <>
    <div className="rail-head">
      <button type="button" className="rail-back-btn" onClick={back}><ArrowLeft size={15} />返回工作台</button>
      <button type="button" className="icon-button" aria-label="收起侧栏" onClick={collapse}><PanelLeft size={17} /></button>
    </div>
    <nav className="settings-navigation nav-rail-track" aria-label="设置分区">
      <Slider vertical activeKey={selected} />
      {groups.map(group => <section key={group} className="nav-section">
        <div className="nav-section-head">{group}</div>
        {choices.filter(item => item.group === group).map(({title, Icon}) =>
          <button key={title} type="button" className="rail-item" aria-current={selected === title ? 'page' : undefined}
            aria-pressed={selected === title} onClick={() => select(title)}>
            <Icon size={16} />
            <span className="truncate">{title}</span>
          </button>)}
      </section>)}
    </nav>
    <UpdateCard props={props} />
  </>;
}

export function SettingsBody({props, selected, open, theme, setTheme}: {props: PanelProps; selected: string; open: boolean;
  theme: Theme; setTheme: (theme: Theme) => void}) {
  const {current, seq, motion} = useSwap(
    selected,
    (from, to) => (sectionIndex.get(to) ?? 0) >= (sectionIndex.get(from) ?? 0) ? 'forward' : 'back',
  );
  const [seen] = useState(() => new Set<string>());
  seen.add(current);
  const bodyRef = useRef<HTMLDivElement>(null);
  useReplayMotion(bodyRef, seq, open);

  return <main className="p2-page settings-page">
    <div ref={bodyRef} className={'settings-swap-host ' + motion}>
      {sections.map(({title, Body, desktop}) => seen.has(title) && (!desktop || props.host.platform === 'desktop') &&
        <div key={title} className="settings-form stagger-wave" hidden={current !== title}>
          {title === '界面' && <div className="card settings-row settings-between"><strong>主题</strong>
            <Tabs label="主题" active={themes.indexOf(theme)} choose={index => setTheme(themes[index])} options={['浅色','深色','跟随系统']} /></div>}
          <Body {...props} active={open && title === current} />
        </div>)}
    </div>
  </main>;
}
