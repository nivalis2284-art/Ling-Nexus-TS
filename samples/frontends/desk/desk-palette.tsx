import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  Bell, Compass, CornerDownLeft, Feather, FolderOpen, History, Layers3,
  LayoutGrid, Maximize2, Moon, Plus, Puzzle, Search, Settings, Sun, Users, X,
} from 'lucide-react';
import type { Snapshot } from '../../../src/core/types.js';
import type { FrontendHost } from '../../../src/frontend-host/types.js';
import type { DeskShell } from './desk-artifacts.js';
import { DESK_PRESETS, type DeskLayout, type DeskPresetId, type DeskSoundEngine } from './desk-utils.js';

interface PaletteAction {
  id: string;
  group: string;
  title: string;
  hint: string;
  keywords: string;
  icon: ReactNode;
  run: () => void;
}

export function DeskQuickPalette({
  open, host, state, shell, theme, folioExpanded, sound,
  onClose, onFocusArtifact, onApplyPreset, onToggleTheme, onToggleExpand,
}: {
  open: boolean;
  host: FrontendHost;
  state: Snapshot;
  shell: DeskShell;
  theme: 'light' | 'dark';
  folioExpanded: boolean;
  sound: DeskSoundEngine;
  onClose: () => void;
  onFocusArtifact: (id: keyof DeskLayout) => void;
  onApplyPreset: (id: DeskPresetId) => void;
  onToggleTheme: () => void;
  onToggleExpand: () => void;
}) {
  const [query, setQuery] = useState('');
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery('');
      setIdx(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  const actions = useMemo<PaletteAction[]>(() => {
    const desktop = host.platform === 'desktop';
    const items: PaletteAction[] = [
      // Archival Folios
      { id: 'ov-context', group: '典藏分卷', title: '打开上下文透视台', hint: '提示词 · 原则 · 请求诊断', keywords: 'context 上下文 原则 提示词 token 诊断', icon: <Layers3 size={15} />, run: () => shell.setOverlay('context') },
      ...(desktop ? [
        { id: 'ov-work', group: '典藏分卷', title: '打开后台工坊', hint: '实验单 · 子代理 · 文件撤销', keywords: 'work 后台 工作 子代理 撤销 归档', icon: <History size={15} />, run: () => shell.setOverlay('work') },
        { id: 'ov-new-work', group: '典藏分卷', title: '起草一份新的后台实验单', hint: '派发独立研究或代码改造任务', keywords: 'new work 新建 起草 实验单 任务', icon: <Plus size={15} />, run: () => shell.openNewWork([]) },
      ] : []),
      { id: 'ov-plugins', group: '典藏分卷', title: '打开插件与记忆活页册', hint: '记忆卡片库 · 定时跟进 · 扩展能力', keywords: 'plugins memory followup 插件 记忆 定时 提醒', icon: <Puzzle size={15} />, run: () => shell.setOverlay('plugins') },
      { id: 'ov-settings', group: '典藏分卷', title: '打开书案总控设置', hint: '服务商 · 模型 · MCP · 技能 · JSONL 备份', keywords: 'settings providers mcp skills backup 设置 模型 权限 备份 恢复 皮肤', icon: <Settings size={15} />, run: () => shell.setOverlay('settings') },
      { id: 'ov-entities', group: '典藏分卷', title: '打开个体篆刻室', hint: '切换、新建或修订伙伴名号与印色', keywords: 'entity entities 个体 伙伴 篆刻 印章 切换', icon: <Users size={15} />, run: () => shell.setOverlay('entities') },
      ...(desktop ? [
        { id: 'ov-projects', group: '典藏分卷', title: '打开项目卷宗匣', hint: '切换本地代码目录与常用工作区', keywords: 'project workspace 项目 目录 工作区 卷宗', icon: <FolderOpen size={15} />, run: () => shell.setOverlay('projects') },
      ] : []),
      { id: 'ov-notif', group: '典藏分卷', title: '查收书案通知信笺', hint: `${state.notifications.length} 封未读提醒`, keywords: 'notifications 通知 信笺 提醒', icon: <Bell size={15} />, run: () => shell.setOverlay('notifications') },

      // Desk Spatial Navigation
      { id: 'nav-folio', group: '书案漫游', title: '聚焦：五孔活页手稿', hint: '漫游至中央主对谈手稿', keywords: 'folio chat 活页 对话 手稿', icon: <Feather size={15} />, run: () => onFocusArtifact('folio') },
      { id: 'nav-memory', group: '书案漫游', title: '聚焦：卢曼记忆卡盒', hint: '漫游至左侧记忆索引卡盒', keywords: 'memory luhmann 记忆 卡盒', icon: <Compass size={15} />, run: () => onFocusArtifact('memory') },
      { id: 'nav-followup', group: '书案漫游', title: '聚焦：3D 翻页挂念钟', hint: '漫游至定时提醒翻页钟', keywords: 'clock followup 翻页钟 定时 挂念', icon: <Compass size={15} />, run: () => onFocusArtifact('followup') },
      ...(desktop ? [
        { id: 'nav-work', group: '书案漫游', title: '聚焦：蓝图实验单', hint: '漫游至右侧后台工作蓝图', keywords: 'blueprint work 蓝图 实验单', icon: <Compass size={15} />, run: () => onFocusArtifact('work') },
      ] : []),
      { id: 'nav-approval', group: '书案漫游', title: '聚焦：裁决签 / 典藏匣', hint: '漫游至右下裁决审批或档案匣', keywords: 'approval crate 裁决 审批 档案匣', icon: <Compass size={15} />, run: () => onFocusArtifact('approval') },

      // Layout Presets & Ambience
      ...((['studio', 'writing', 'workshop', 'compact'] as DeskPresetId[]).map(pid => ({
        id: `preset-${pid}`,
        group: '空间排布与氛围',
        title: `切换桌面布局：${DESK_PRESETS[pid].label}`,
        hint: DESK_PRESETS[pid].hint,
        keywords: `layout preset 布局 排布 ${DESK_PRESETS[pid].label} ${pid}`,
        icon: <LayoutGrid size={15} />,
        run: () => onApplyPreset(pid),
      }))),
      {
        id: 'act-expand',
        group: '空间排布与氛围',
        title: folioExpanded ? '还原活页手稿至书案' : '专注展开活页手稿全屏阅读',
        hint: '最大化中央手稿，沉浸长文交流',
        keywords: 'focus expand 专注 全屏 放大 还原',
        icon: <Maximize2 size={15} />,
        run: onToggleExpand,
      },
      {
        id: 'act-theme',
        group: '空间排布与氛围',
        title: theme === 'dark' ? '切换为昼光棉纸书案' : '点亮深夜琥珀台灯模式',
        hint: '昼夜两套精调纸墨色域',
        keywords: 'theme dark light 昼光 深夜 台灯 暗色 亮色',
        icon: theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />,
        run: onToggleTheme,
      },

      // Quick Entity Switch
      ...(state.entities ?? []).filter(e => e.id !== state.entity?.id).map(item => ({
        id: `ent-${item.id}`,
        group: '切换伙伴书案',
        title: `切换至「${item.name}」的书案`,
        hint: '切换独立手稿、记忆卡盒与后台任务',
        keywords: `entity switch 切换 ${item.name}`,
        icon: <Users size={15} />,
        run: () => { void shell.switchEntity(item.id); },
      })),
    ];
    return items;
  }, [host.platform, state.notifications.length, state.entities, state.entity?.id, shell, folioExpanded, theme, onFocusArtifact, onApplyPreset, onToggleExpand, onToggleTheme]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(a =>
      a.title.toLowerCase().includes(q)
      || a.hint.toLowerCase().includes(q)
      || a.keywords.toLowerCase().includes(q)
      || a.group.toLowerCase().includes(q),
    );
  }, [actions, query]);

  useEffect(() => { setIdx(0); }, [query]);

  if (!open) return null;

  function runItem(item: PaletteAction) {
    sound.folioUnfurl();
    onClose();
    item.run();
  }

  return (
    <div
      className="desk-palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="书案速查索引卡"
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="desk-palette-card">
        <div className="desk-palette-input-row">
          <Search size={16} />
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="检索书案功能、分卷、漫游定位或布局预设… (↑↓ 择项 · Enter 执行)"
            onKeyDown={e => {
              if (e.key === 'Escape') { e.preventDefault(); onClose(); }
              else if (e.key === 'ArrowDown') { e.preventDefault(); setIdx(i => (filtered.length ? (i + 1) % filtered.length : 0)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setIdx(i => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0)); }
              else if (e.key === 'Enter' && filtered[idx]) { e.preventDefault(); runItem(filtered[idx]); }
            }}
          />
          <button type="button" className="icon-button" aria-label="关闭速查卡" onClick={onClose}>
            <X size={16} />
          </button>
        </div>

        <div className="desk-palette-list">
          {filtered.length ? filtered.map((item, i) => {
            const showGroup = i === 0 || filtered[i - 1].group !== item.group;
            return (
              <div key={item.id}>
                {showGroup && <div className="desk-palette-group">{item.group}</div>}
                <button
                  type="button"
                  className={`desk-palette-row${i === idx ? ' is-selected' : ''}`}
                  onMouseEnter={() => setIdx(i)}
                  onClick={() => runItem(item)}
                >
                  <span className="desk-palette-ico">{item.icon}</span>
                  <span className="desk-palette-text">
                    <strong>{item.title}</strong>
                    <small>{item.hint}</small>
                  </span>
                  {i === idx && <kbd className="desk-palette-enter"><CornerDownLeft size={11} /></kbd>}
                </button>
              </div>
            );
          }) : (
            <p className="desk-palette-empty">未检索到匹配的书案指令或物件。</p>
          )}
        </div>

        <footer className="desk-palette-foot">
          <span>INDEX CARD // CTRL+K 随时呼出书案速查索引</span>
          <span>{filtered.length} 项直达</span>
        </footer>
      </div>
    </div>
  );
}
