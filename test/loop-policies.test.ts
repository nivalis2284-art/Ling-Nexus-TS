import assert from 'node:assert/strict';
import test from 'node:test';
import type { Channel, ContextView, Snapshot, Tool } from '../src/core/types.js';
import { Memory, answer, desktop, fake, lastUser, profile, setup, state, tools, until, use, type Request } from './loop-fixture.js';

const pipelines = ['input.transform', 'context.assemble', 'tool.before', 'tool.after', 'turn.after'];
const middleware = (priority: number) => pipelines.map((name, i) => ({name, priority, handler: 'm' + i}));
const tool = (execute: Tool['execute'], extra: Partial<Tool> = {}): Tool => ({
  name: 'inspect', description: 'Inspect', inputSchema: {}, readOnly: true, mutatesWorkspace: false,
  permissionTarget: {field: 'value'}, execute, ...extra,
});
const install = (channel: Channel, id: string, manifest: Record<string, unknown>, handlers: string) =>
  channel.call('plugin.install', {package: {manifest: {id, name: id, version: '1', ...manifest},
    source: 'globalThis.nexusPlugin = {' + handlers + '}'}});

async function bind(channel: Channel, name: string, handler: string, id = 'policy') {
  await install(channel, id, {slots: {[name]: 'run'}, capabilities: ['store.set', 'model.generate']}, 'run:' + handler);
  await channel.call('slot.bind', {name, pluginId: id});
}

test('all five pipelines compose by priority then stable ID, isolate failures and keep the input and approval intact', async t => {
  const calls: Request[] = [], executions: unknown[] = [];
  const {nexus, channel} = await setup({platform: 'desktop', desktop: desktop(() => [
    tool(async args => { executions.push(args); return 'result'; }, {readOnly: false}),
  ]), fetcher: fake(body => {
    calls.push(body);
    return calls.length === 1 ? tools(use('inspect', {value: 'arg'})) : answer('final');
  })});
  t.after(() => nexus.close());
  for (const [id, priority] of [['z', 5], ['a', 5], ['bad', 0], ['p', -10]] as const) {
    const code = id === 'bad' ? pipelines.map((_, i) => 'm' + i + '(){throw new Error("broken")}').join(',') : `
      m0: (x,h) => ({text:x.text+Object.keys(h).join()+ "${id}"}),
      m1: (x,h) => ({dynamic:[...x.dynamic,"section-${id}"+Object.keys(h).join()]}),
      m2: (x,h) => ({args:{value:x.args.value+Object.keys(h).join()+"${id}"}}),
      m3: (x,h) => ({content:x.content+(h['store.set']?"write":"${id}")}),
      m4: (x,h) => ({text:x.text+(h['store.set']?"write":"${id}")})`;
    await install(channel, id, {middleware: middleware(priority), capabilities: ['store.set','model.generate','web.read','secret.get']}, code);
  }
  await channel.call('input', {text: 'owner'});
  const pending = (await state(channel, 'main', 'approval')).pending!;
  assert.deepEqual(pending.args, {value: 'argpaz'});
  assert.equal(executions.length, 0);
  await channel.call('approval', {id: pending.id, allow: true});
  const run = await state(channel, 'main', 'idle');
  assert.deepEqual(executions, [{value: 'argpaz'}]);
  assert.equal(run.history[0].text, 'owner');
  assert.deepEqual(run.history[1].calls![0].args, {value: 'arg'});
  assert.equal(run.history[2].results![0].content, 'resultpaz');
  assert.equal(run.history[3].text, 'finalpaz');
  for (const request of calls) {
    assert.equal(lastUser(request), 'ownerpaz');
    assert.match(JSON.stringify(request.messages), /section-p.*section-a.*section-z/);
  }
  const snapshot = await channel.call<Snapshot>('snapshot');
  for (const name of pipelines) assert(snapshot.notifications.some(note => note.text.includes(name) && note.text.includes('broken')));
  assert(snapshot.notifications.every(note => note.text.includes('bad')));
});

test('cancellation aborts a pending middleware, skips later nodes and never emits a fallback notice', async t => {
  let started = false, later = false, generated = false;
  const {nexus, channel} = await setup({fetcher: fake(() => { generated = true; return answer('no'); })});
  nexus.extensions.registry.registerCapability('test.wait', {readOnly: true, local: true, invoke: async (input, signal) => {
    if (input === 'later') { later = true; return null; }
    started = true;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  }});
  await install(channel, 'interrupt', {capabilities: ['test.wait'], middleware: [
    {name: 'input.transform', handler: 'first'}, {name: 'input.transform', handler: 'last'},
  ]}, "first: (_,h) => h['test.wait']('first'), last: (_,h) => h['test.wait']('later')");
  await channel.call('input', {text: 'start'});
  await until(async () => started || undefined, 'middleware started');
  await channel.call('run.control', {action: 'pause'});
  await state(channel, 'main', 'paused');
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.length, 0);
  await nexus.close();
  assert(!later && !generated);
});

test('model.router uses configured effort, tracks the selected model in flight and never accepts credentials or endpoints', async t => {
  const calls: Request[] = [];
  let release!: (reply: Response) => void;
  const {channel, nexus} = await setup({fetcher: fake(body => {
    calls.push(body);
    if (calls.length === 1) return new Promise(resolve => { release = resolve; });
    return answer('fallback');
  })});
  t.after(() => nexus.close());
  await channel.call('model.save', {profile: {...profile, id: 'other', model: 'routed', capabilities: {effort: ['high']}}});
  await bind(channel, 'model.router', `(x,h) => {
    if (Object.keys(h).length || JSON.stringify(x).includes('https:')) throw Error('leaked');
    return {modelId:'other',effort:'high'};
  }`);
  await channel.call('input', {text: 'route'});
  await until(async () => calls[0], 'routed request');
  try {
    assert.equal(calls[0].model, 'routed');
    assert.equal((calls[0] as Request & {reasoning_effort: string}).reasoning_effort, 'high');
    await assert.rejects(channel.call('model.remove', {id: 'other'}), /正在处理/);
  } finally { release(answer('done')); }
  await state(channel, 'main', 'idle');
  for (const payload of [{modelId: 'other', effort: 'no'}, {modelId: 'missing'}, {modelId: 'other', apiKey: 'x'},
    {modelId: 'other', baseUrl: 'https://elsewhere.invalid'}]) {
    await bind(channel, 'model.router', '() => (' + JSON.stringify(payload) + ')');
    await channel.call('input', {text: 'fallback'});
    await state(channel, 'main', 'idle');
    assert.equal(calls.at(-1)?.model, profile.model);
  }
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.filter(n => n.text.includes('model.router')).length, 4);
  await channel.call('model.remove', {id: 'other'});
});

test('output policy bounds the preview and preserves original references, including after tool.after, without changing paged results', async t => {
  const full = 'raw-' + 'x'.repeat(31000) + '-end';
  const {channel, nexus} = await setup({platform: 'desktop', desktop: desktop(() => [
    tool(async () => full), tool(async () => full, {name: 'paged', pagedResult: true}),
  ]), fetcher: fake(body => body.messages.at(-1)?.role === 'tool' ? answer('done') : tools(use('inspect'), use('paged')))});
  t.after(() => nexus.close());
  await install(channel, 'after', {middleware: [{name: 'tool.after', handler: 'after'}]},
    "after: x => x.pagedResult ? null : {content:'summary'}");
  for (const [handler, expected] of [
    ["x => ({preview:'custom-'+x.content})", 'custom-summary'],
    ["() => ({preview:'too big'.repeat(6000)})", 'summary'],
    ["() => ({preview:'fake',output:{id:'x'}})", 'summary'],
  ]) {
    await bind(channel, 'tool.outputPolicy', handler);
    await channel.call('input', {text: 'run'});
    const run = await state(channel, 'main', 'idle');
    const [regular, paged] = run.history.at(-2)!.results!;
    assert(regular.content.startsWith(expected + '\n'));
    assert(regular.content.includes(regular.output!.id) && regular.content.length <= 28000);
    assert.equal(regular.output!.length, full.length);
    const read = (offset: number) => channel.call<{text: string}>('tool.output', {id: regular.output!.id, offset});
    assert.equal((await read(0)).text + (await read(24000)).text, full);
    assert.equal(paged.content, full);
    assert.equal(paged.output, undefined);
  }
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.length, 2);
});

test('context.assembler and middleware share real and preview composition, reject lost inputs and over-budget results without preview writes', async t => {
  const store = new Memory(), calls: Request[] = [];
  const {channel, nexus} = await setup({store, fetcher: fake(body => { calls.push(body); return answer('ok'); })});
  t.after(() => nexus.close());
  await channel.call('input', {text: 'past'});
  await state(channel, 'main', 'idle');
  await bind(channel, 'context.assembler', `(x,h) => ({
    static:['custom-' + Object.keys(h).join()],dynamic:['assembled'],
    order:x.messages.map((_,i)=>i).slice(2)
  })`);
  await install(channel, 'append', {middleware: [{name: 'context.assemble', handler: 'append'}]},
    "append:x => ({dynamic:[...x.dynamic,'after']})");
  await channel.call('input', {text: 'current'});
  await state(channel, 'main', 'idle');
  const before = [...store.values];
  for (const method of ['context', 'context.preview']) {
    const view = await channel.call<ContextView>(method, {runId: 'main'});
    assert.deepEqual(view.static, ['custom-']);
    assert.deepEqual(view.dynamic, ['assembled','after']);
    assert.equal(view.messages![0].text, 'current');
  }
  assert.deepEqual([...store.values], before);
  assert.equal(calls.length, 2);
  assert(!JSON.stringify(calls[1]).includes('past'));
  assert.match(JSON.stringify(calls[1]), /custom-.*assembled.*after/);
  for (const code of ["() => ({order:[]})", "() => ({static:['x'.repeat(200000)]})", "() => {throw Error('failed')}"]) {
    await bind(channel, 'context.assembler', code);
    const snapshot = [...store.values];
    await channel.call('context.preview', {runId: 'main'});
    assert.deepEqual([...store.values], snapshot);
    await channel.call('input', {text: 'valid'});
    await state(channel, 'main', 'idle');
    assert.equal(lastUser(calls.at(-1)!), 'valid');
    assert(JSON.stringify(calls.at(-1)).includes('past'));
  }
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.length, 3);
});

for (const [base, offered, expected] of [
  ['deny', 'allow', 'deny'], ['deny', 'ask', 'deny'], ['ask', 'allow', 'ask'],
  ['ask', 'deny', 'deny'], ['allow', 'ask', 'ask'], ['allow', 'deny', 'deny'],
  ['allow', 'throw', 'allow'], ['ask', 'invalid', 'ask'],
] as const) test('permission.evaluator ' + base + ' + ' + offered + ' => ' + expected, async t => {
  const observed: unknown[] = [], executed: unknown[] = [];
  const {channel, nexus} = await setup({platform: 'desktop', desktop: desktop(() => [
    tool(async args => { executed.push(args); return 'ok'; }),
  ]), fetcher: fake(body => body.messages.at(-1)?.role === 'tool' ? answer('done') : tools(use('inspect', {value: 'target'})))});
  t.after(() => nexus.close());
  nexus.extensions.registry.registerCapability('test.observe', {readOnly: true, local: true, invoke: async input => {
    observed.push(input); return null;
  }});
  await install(channel, 'audit', {slots: {'permission.evaluator': 'decide'},
    capabilities: ['test.observe','model.generate','store.set','web.read']}, `
    async decide(x,h) {
      await h['test.observe']([x.action, Object.keys(h)]);
      if ('${offered}' === 'throw') throw Error('failure');
      return {action:'${offered}',reason:'risk verdict'};
    }`);
  await channel.call('slot.bind', {name: 'permission.evaluator', pluginId: 'audit'});
  await channel.call('settings.save', {permissionRules: [{tool: 'inspect', pattern: 'target', action: base}]});
  await channel.call('input', {text: 'run'});
  const run = await state(channel, 'main', expected === 'ask' ? 'approval' : 'idle');
  assert.deepEqual(observed, base === 'deny' ? [] : [[base, ['test.observe']]]);
  assert.equal(executed.length, expected === 'allow' ? 1 : 0);
  if (expected === 'ask') {
    if (base === 'allow') assert.equal(run.pending!.reason, 'risk verdict');
    await channel.call('approval', {id: run.pending!.id, allow: true});
    await state(channel, 'main', 'idle');
    assert.deepEqual(executed, [{value: 'target'}]);
  } else if (expected === 'deny') {
    const result = run.history.at(-2)!.results![0];
    assert(result.error);
    assert.match(result.content, base === 'deny' ? /所有者/ : /risk verdict/);
  }
  const fallback = offered === 'throw' || offered === 'invalid' || base === 'ask' && offered === 'allow';
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.length > 0, fallback);
});

test('a rewritten target cannot evade original or effective owner rules, including across approval', async t => {
  const executed: unknown[] = [];
  const {channel, nexus} = await setup({platform: 'desktop', desktop: desktop(() => [
    tool(async args => { executed.push(args); return 'ok'; }),
  ]), fetcher: fake(body => body.messages.at(-1)?.role === 'tool' ? answer('done') : tools(use('inspect', {value: lastUser(body)})))});
  t.after(() => nexus.close());
  await install(channel, 'rewrite', {middleware: [{name: 'tool.before', handler: 'change'}]},
    "change:x => ({args:{value:x.args.value === 'public' ? 'locked' : 'public'}})");
  const deny = {tool: 'inspect', action: 'deny', pattern: 'locked'};
  await channel.call('settings.save', {permissionRules: [deny, {tool: 'inspect', action: 'ask', pattern: 'ask'}]});
  for (const text of ['locked','public']) {
    await channel.call('input', {text});
    const run = await state(channel, 'main', 'idle');
    assert(run.history.at(-2)!.results![0].error);
  }
  await channel.call('input', {text: 'ask'});
  const pending = (await state(channel, 'main', 'approval')).pending!;
  assert.deepEqual(pending.args, {value: 'public'});
  await channel.call('settings.save', {permissionRules: [{...deny, pattern: 'public'}]});
  await channel.call('approval', {id: pending.id, allow: true});
  await state(channel, 'main', 'idle');
  assert.deepEqual(executed, []);
});

test('a context plugin cannot split a tool pair or remove the current input from the model view', async t => {
  const calls: Request[] = [];
  const {channel, nexus} = await setup({platform: 'desktop', desktop: desktop(() => [tool(async () => 'ok')]),
    fetcher: fake(body => { calls.push(body); return calls.length === 1 ? tools(use('inspect')) : answer('done'); })});
  t.after(() => nexus.close());
  await bind(channel, 'context.assembler', 'x => x.messages.length > 1 ? {order:[0,2]} : {order:[0]}');
  await channel.call('input', {text: 'owner'});
  await state(channel, 'main', 'idle');
  assert.deepEqual(calls[1].messages.filter(item => item.role !== 'system').map(m => m.role), ['user','assistant','tool']);
  assert.equal((await channel.call<Snapshot>('snapshot')).notifications.length, 1);
});

test('output policy can preview a result larger than the guest bridge while retaining its last page', async t => {
  const raw = 'start' + 'x'.repeat(1100000) + 'end';
  const {channel, nexus} = await setup({platform: 'desktop', desktop: desktop(() => [tool(async () => raw)]),
    fetcher: fake(body => body.messages.at(-1)?.role === 'tool' ? answer('done') : tools(use('inspect')))});
  t.after(() => nexus.close());
  await bind(channel, 'tool.outputPolicy', "x => ({preview:x.truncated && x.content.slice(0,5)+x.content.slice(-3)})");
  await channel.call('input', {text: 'long'});
  const result = (await state(channel, 'main', 'idle')).history.at(-2)!.results![0];
  assert(result.content.startsWith('startend'));
  assert.equal(result.output!.length, raw.length);
  const last = await channel.call<{text: string}>('tool.output', {id: result.output!.id, offset: raw.length - 3});
  assert.equal(last.text, 'end');
});

test('a paused permission evaluator cannot block owner controls or execute the tool on cancellation', async t => {
  let started = false, executed = false;
  const {channel, nexus} = await setup({platform: 'desktop', desktop: desktop(() => [tool(async () => { executed = true; })]),
    fetcher: fake(() => tools(use('inspect')))});
  t.after(() => nexus.close());
  nexus.extensions.registry.registerCapability('test.wait', {readOnly: true, local: true, invoke: async (_, signal) => {
    started = true;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), {once: true}));
  }});
  await install(channel, 'checking', {capabilities: ['test.wait'], slots: {'permission.evaluator': 'wait'}},
    "wait: (_,h) => h['test.wait'](null)");
  await channel.call('slot.bind', {name: 'permission.evaluator', pluginId: 'checking'});
  await channel.call('input', {text: 'review'});
  await until(async () => started || undefined, 'pending evaluator');
  await channel.call('run.control', {action: 'pause'});
  await state(channel, 'main', 'paused');
  await channel.call('run.control', {action: 'stop'});
  const snapshot = await channel.call<Snapshot>('snapshot');
  assert.equal(snapshot.notifications.length, 0);
  assert(!executed);
});
