import type {PluginManifest, PluginTool} from '../src/plugins/types.js';

type Host = Record<string, (input: unknown) => Promise<unknown>>;
const states = ['待跟进', '已提醒', '已完成', '已取消', '已到期'];
const prefix = 'plan:';
const hour = 3_600_000;
type Plan = {
  topic: string; note: string; at: number; intervalHours: number; status: string; lastAt?: number;
};

const properties = {
  topic: {type: 'string', maxLength: 120},
  note: {type: 'string', maxLength: 900},
  at: {anyOf: [{type: 'integer'}, {type: 'string', format: 'date-time'}], description: '执行时间，Unix 毫秒或带时区的 ISO-8601'},
  intervalHours: {type: 'number', description: '0 为单次，周期最短 1 分钟'},
  status: {type: 'string', enum: states},
};
const idField = {id: {type: 'string'}};
function tool(name: string, handler: string, description: string, fields: object, required: string[], readOnly: boolean): PluginTool {
  return {name, handler, description, inputSchema: {type: 'object', properties: fields, required, additionalProperties: false},
    readOnly, mutatesWorkspace: false, scopes: ['main']};
}

export const manifest: PluginManifest = {
  id: 'followup', name: '定时跟进与提醒', version: '1.1.0',
  capabilities: ['store.get', 'store.list', 'store.set', 'wake.schedule'],
  hooks: {on_scheduled_wake: 'due', on_restore: 'restore'},
  pages: [{
    id: 'plans', title: '跟进安排',
    description: '用本地时间安排一次提醒，或按小时重复。编辑具体时间即可延期，切换状态可完成或取消。主动唤醒由插件详情中的所有者权限控制。Android 需保持宿主可运行。',
    records: {
      label: '跟进', listTool: 'followup_list', readTool: 'followup_read', createTool: 'followup_create', updateTool: 'followup_update',
      filters: [{key: 'status', label: '状态', type: 'select', options: states}],
      fields: [
        {key: 'topic', label: '主题', type: 'text', required: true},
        {key: 'note', label: '跟进说明', type: 'textarea'},
        {key: 'at', label: '触发时间', type: 'datetime', required: true},
        {key: 'intervalHours', label: '重复间隔（小时，0 为单次）', type: 'number'},
        {key: 'status', label: '状态', type: 'select', options: states},
      ],
    },
  }],
  tools: [
    tool('followup_create', 'create', '按所有者要求创建一次性或周期性跟进。需要主题和明确时间。', properties, ['topic', 'at'], false),
    tool('followup_update', 'update', '按所有者要求修改、延期、完成（已完成）或取消（已取消）安排。只传要修改的字段。', {...properties, ...idField}, ['id'], false),
    tool('followup_list', 'list', '按关键词或状态查看跟进安排。可用 nextOffset 继续。', {
      query: {type: 'string'}, status: properties.status, offset: {type: 'integer'},
    }, [], true),
    tool('followup_read', 'read', '查看完整的跟进说明、触发时间、周期与状态。', idField, ['id'], true),
  ],
};

function planFrom(args: Record<string, unknown>, previous?: Plan): Plan {
  const topic = args.topic ?? previous?.topic;
  const note = args.note ?? previous?.note ?? '';
  const time = args.at ?? previous?.at;
  const at = typeof time === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/i.test(time)
    ? Date.parse(time) : time;
  const intervalHours = args.intervalHours ?? previous?.intervalHours ?? 0;
  const status = args.status ?? previous?.status ?? states[0];
  if (typeof topic !== 'string' || !topic.trim() || topic.length > 120) throw new Error('主题须为 1 至 120 字符');
  if (typeof note !== 'string' || note.length > 900) throw new Error('跟进说明最多 900 字符');
  if (typeof status !== 'string' || !states.includes(status)) throw new Error('请选择有效状态');
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0 || at > 8.64e15
      || (status === states[0] && at <= Date.now() && at !== previous?.at)) throw new Error('待跟进的时间须在未来');
  if (typeof intervalHours !== 'number' || !Number.isFinite(intervalHours)
      || (intervalHours !== 0 && (intervalHours < 1 / 60 || intervalHours > 8760))) throw new Error('重复间隔应为 1 分钟至 8760 小时，单次请填 0');
  if ((!previous && status !== states[0]) || (status === states[0] && previous && previous.status !== states[0] && at <= Date.now())) {
    throw new Error('新安排须选择未来时间与待跟进状态');
  }
  return {...previous, topic: topic.trim(), note: note.trim(), at, intervalHours, status};
}

async function find(host: Host, key: unknown): Promise<[string, Plan]> {
  if (typeof key !== 'string' || !key.startsWith(prefix)) throw new Error('请输入跟进安排 ID');
  const plan = await host['store.get']({key}) as Plan | null;
  if (!plan) throw new Error('找不到跟进安排');
  return [key, plan];
}

function schedulePlan(key: string, plan: Plan, expected: Plan | null) {
  return {key, at: plan.status === states[0] ? plan.at : null,
    reason: `定时跟进 · ${plan.topic}${plan.note ? '\n' + plan.note : ''}`,
    record: {key, value: plan, expected}};
}

async function save(host: Host, key: string, plan: Plan, expected: Plan | null) {
  await host['wake.schedule'](schedulePlan(key, plan, expected));
  return {id: key, ...plan};
}

async function plans(host: Host) {
  const entries: [string, Plan][] = [];
  let before: string | undefined;
  for (;;) {
    const rows = await host['store.list']({prefix, limit: 200, ...(before ? {before} : {})}) as [string, Plan][];
    entries.push(...rows);
    if (rows.length < 200 || rows.at(-1)?.[0] === before) break;
    before = rows.at(-1)?.[0];
  }
  return entries;
}

function advance(previous: Plan, delivered: boolean): Plan {
  const now = Date.now();
  const interval = Math.round(previous.intervalHours * hour);
  const at = interval ? previous.at + (Math.floor(Math.max(0, now - previous.at) / interval) + 1) * interval : previous.at;
  return {...previous, at, status: interval ? '待跟进' : delivered ? '已提醒' : '已到期', ...(delivered ? {lastAt: now} : {})};
}

export const handlers = {
  async create(input: Record<string, unknown>, host: Host) {
    const plan = planFrom(input);
    const id = `${prefix}${String(Date.now()).padStart(13, '0')}-${Math.random().toString(36).slice(2)}`;
    return save(host, id, plan, null);
  },
  async update(input: Record<string, unknown>, host: Host) {
    const [id, plan] = await find(host, input.id);
    return save(host, id, planFrom(input, plan), plan);
  },
  async list(input: {query?: string; status?: string; offset?: number}, host: Host) {
    const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
    const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
    const entries = (await plans(host)).filter(([, plan]) =>
      (!input.status || plan.status === input.status) && `${plan.topic}\n${plan.note}`.toLowerCase().includes(query));
    entries.sort(([, a], [, b]) => Number(b.status === states[0]) - Number(a.status === states[0])
      || (a.status === states[0] ? a.at - b.at : (b.lastAt ?? b.at) - (a.lastAt ?? a.at)));
    return {records: entries.slice(offset, offset + 10).map(([id, plan]) =>
      ({id, kind: plan.status, at: plan.status === states[0] ? plan.at : plan.lastAt ?? plan.at, title: plan.topic,
        label: plan.intervalHours ? `每 ${plan.intervalHours} 小时` : '单次', excerpt: plan.note})),
      total: entries.length, nextOffset: offset + 10 < entries.length ? offset + 10 : null};
  },
  async read(input: {id: string}, host: Host) {
    const [id, plan] = await find(host, input.id);
    const summary = [plan.topic, plan.note, plan.status, plan.intervalHours ? `每 ${plan.intervalHours} 小时` : '单次'];
    return {id, text: summary.filter(Boolean).join('\n'), nextCursor: null, form: plan, ...plan};
  },
  async due(input: {key?: string; at: number}, host: Host) {
    if (!input.key) return null;
    const plan = await host['store.get']({key: input.key}) as Plan | null;
    if (plan?.status === states[0] && plan.at === input.at) await save(host, input.key, advance(plan, true), plan);
    return null;
  },
  async restore(input: {pending?: {pluginId: string; key?: string}[]}, host: Host) {
    const pending = new Set(input.pending?.filter(item => item.pluginId === 'followup').map(item => item.key));
    const expiredBefore = Date.now() - hour;
    const updates = (await plans(host)).filter(([id, plan]) =>
      plan.status === states[0] && (plan.at <= expiredBefore || !pending.has(id)))
      .map(([id, plan]) => schedulePlan(id, plan.at <= expiredBefore ? advance(plan, false) : plan, plan));
    for (let i = 0; i < updates.length; i += 100) {
      await host['wake.schedule'](updates.slice(i, i + 100));
    }
    return null;
  },
};
