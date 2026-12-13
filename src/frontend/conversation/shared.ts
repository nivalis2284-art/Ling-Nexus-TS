import { useLayoutEffect, useState } from 'react';
import type { Channel, RunView } from '../../core/types.js';

export function usePresence(open: boolean, exitMs = 300): {mounted: boolean; shown: boolean} {
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(open);

  useLayoutEffect(() => {
    const animate = typeof document !== 'undefined' && Boolean(document.querySelector('.shell'))
      && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
    if (open) {
      setMounted(true);
      if (!animate) {
        setShown(true);
        return;
      }
      let frame2 = 0;
      const frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(frame1);
        cancelAnimationFrame(frame2);
      };
    }
    setShown(false);
    if (!mounted) return;
    if (!animate || exitMs <= 0) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);

  return {mounted, shown};
}

export type Notify = (message: string, kind?: 'error' | 'success') => void;
export type Upload = { name: string; mediaType: string; data: string };

export type Submission = {payload: string; requestId: string};

export function submissionId(ref: {current: Submission | undefined}, payload: unknown): string {
  const serialized = JSON.stringify(payload);
  if (ref.current?.payload !== serialized) ref.current = {payload: serialized, requestId: crypto.randomUUID()};
  return ref.current.requestId;
}

export function imagePreview(mediaType: string): boolean {
  return /^image\/(png|jpeg|gif|webp)$/.test(mediaType);
}

export const statusLabels: Record<RunView['status'], string> = {
  idle: '等待输入', queued: '排队中', running: '进行中', approval: '等待审批',
  question: '等待回答', waiting: '等待子代理', paused: '已暂停',
  done: '已完成', cancelled: '已取消', failed: '失败',
};

const toolLabels: Record<string, string> = {
  read: '读取', write: '写入', edit: '修改', apply_patch: '应用补丁',
  shell: '执行命令', glob: '查找文件', grep: '搜索内容', sandbox_code: '运行沙盒代码',
  web_search: '搜索网页', web_read: '读取网页', skill_read: '读取技能', skill_install: '安装技能', plugin_install: '安装插件', ask_owner: '向你提问',
  attachment_read: '读取附件', tool_output: '读取工具原文',
  process_list: '查看进程', process_read: '读取进程输出', process_output: '读取命令日志',
  process_wait: '等待进程', process_stop: '停止进程',
  work_start: '创建后台工作', work_list: '查看后台工作', work_read: '读取工作记录',
  work_message: '向工作发送消息', work_control: '控制后台工作', work_pause_all: '暂停全部后台工作',
  work_update: '更新工作进展',
  subagent_start: '委派子代理', subagent_list: '查看子代理', subagent_read: '读取子代理记录',
  subagent_message: '向子代理发送消息', subagent_control: '控制子代理', subagent_model: '切换子代理模型',
  subagent_wait: '等待子代理',
  list_memories: '查看记忆', read_memory: '读取记忆', remember_note: '保存记忆',
  update_memory: '更新记忆', remove_memory: '删除记忆',
  followup_create: '创建跟进', followup_update: '更新跟进', followup_list: '查看跟进', followup_read: '读取跟进',
};

export function toolLabel(name: string): string {
  if (Object.hasOwn(toolLabels, name)) return toolLabels[name];
  if (name === '工具结果') return name;
  return (name.startsWith('mcp_') ? 'MCP 工具 · ' : '插件工具 · ') + name.replace(/^mcp_/, '').replaceAll('_', ' ');
}

export const workModeLabel = (mode: RunView['mode']) => mode === 'inspect' ? '只读调查' : '执行';

export function isActive(run: RunView): boolean {
  return ['queued', 'running', 'approval', 'question', 'waiting'].includes(run.status);
}

export function isIdle(run: RunView): boolean {
  return run.status === 'paused' || (!isActive(run) && !run.pending && !run.inbox?.length);
}

export async function invoke<T>(channel: Channel, notify: Notify, reload: () => Promise<void>, action: string, input: unknown, onAccepted?: () => void): Promise<{ok: true; value: T} | {ok: false}> {
  let value: T;
  try {
    value = await channel.call<T>(action, input);
  } catch (error) {
    notify(error instanceof Error ? error.message : String(error), 'error');
    return {ok: false};
  }
  onAccepted?.();
  try {
    await reload();
  } catch (error) {
    notify(`操作已完成，刷新失败：${error instanceof Error ? error.message : String(error)}`, 'error');
  }
  return {ok: true, value};
}

export function pretty(value: unknown): string {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value, null, 2) ?? ''; } catch { return String(value); }
}
