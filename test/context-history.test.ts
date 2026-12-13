import assert from 'node:assert/strict';
import test from 'node:test';
import { assemble, assertGenerationInput, clipTools, estimate, estimateSegments, previewAssembly } from '../src/core/context.js';
import type { History } from '../src/core/types.js';
import type { Message, ModelProfile } from '../src/model/index.js';
import { buildRequest, nativeContinuation } from '../src/model/requests.js';

const prompt = {static: ['system rules'], dynamic: ['workspace']};
const profile: ModelProfile = {
  id: 'context-test', protocol: 'openai_chat_completions', model: 'fixture',
  baseUrl: 'https://example.test/v1', contextWindow: 10_000, maxOutputTokens: 1_000,
  capabilities: {tools: true, images: true},
};
const summary = '## 目标\n- 保留用户需求\n## 进度\n- 下一步继续';
const reply = (text: string): History => ({role: 'assistant', text, calls: []});
const user = (text: string): History => ({role: 'user', text});
const toolCall = (id: string): History => ({role: 'assistant', text: '', calls: [{id, name: 'read', args: {path: 'file'}}]});
const result = (id: string, content: string): History => ({role: 'tool', results: [{id, content}]});
const noHook = async () => {};

function longConversation(): History[] {
  return [
    user('A'.repeat(7_800)), reply('first completed'),
    user('C'.repeat(6_000)), toolCall('first'), result('first', 'R'.repeat(800)), reply('second completed'),
    user('D'.repeat(7_500)), toolCall('second'), result('second', 'S'.repeat(800)),
  ];
}

test('estimates preserve image accounting and the sum of context segments', () => {
  const tools = [{name: 'read', description: 'Read a file', inputSchema: {type: 'object'}}];
  const history: History[] = [{role: 'user', text: '截图', files: [{id: 'a', name: 'image.png', mediaType: 'image/png', size: 10}]}];
  const segments = estimateSegments(prompt, tools, history, true);
  assert.equal(segments.total, estimate(prompt, tools, history, true));
  assert.equal(segments.total, segments.system + segments.tools + segments.history);
  assert.equal(segments.history - estimateSegments(prompt, tools, history, false).history, 1_600);
  const event: History = {role: 'event', text: 'work finished'};
  assert.equal(estimate(prompt, [], [event]), estimate(prompt, [], [{role: 'user', text: '【系统投递的后台工作事件】\nwork finished'}]));
});

test('compaction keeps current tool cycles whole and includes the existing Markdown checkpoint', async () => {
  const history = longConversation();
  const previous = {through: 8, summary: '## 既有记录\n先前的目标', at: 1};
  const requests: string[] = [];
  const hooks: {from: number; through: number; estimate: number}[] = [];
  const assembled = await assemble(prompt, [], history, previous, profile, async (system, messages) => {
    assert.match(system.static.join('\n'), /Markdown/);
    assert.equal(messages[0].role, 'user');
    if (messages[0].role === 'user') requests.push(messages[0].text);
    return summary;
  }, async details => { hooks.push(details); }, 8);
  assert(requests[0].includes(previous.summary));
  assert.deepEqual(hooks.map(({from, through}) => ({from, through})), [{from: 8, through: assembled.checkpoint!.through}]);
  assert.equal(assembled.checkpoint?.summary, summary);
  assert.deepEqual(assembled.messages, history.slice(assembled.checkpoint!.through - 8));
  assert(assembled.messages.some(message => message.role === 'tool' && message.results[0].id === 'second'));
  assert(estimate(assembled.context, [], assembled.messages) <= profile.contextWindow - profile.maxOutputTokens);
});

test('large windows allow a whole Markdown summary request well above the old 12,000-token limit', async () => {
  const model = {...profile, contextWindow: 70_000, maxOutputTokens: 4_000};
  const history = [user('older-marker '.repeat(4_000)), reply('old answer'), user('current '.repeat(2_000))];
  let requestTokens = 0;
  const assembled = await assemble(prompt, [], history, undefined, model, async (system, messages) => {
    requestTokens = estimate(system, [], messages, false);
    assert(messages[0].role === 'user' && messages[0].text.includes('older-marker'));
    return '# 先前目标\n继续任务';
  }, noHook, 0, true);
  assert(requestTokens > 12_000 && requestTokens <= model.contextWindow - model.maxOutputTokens);
  assert.equal(assembled.checkpoint?.through, 2);
  assert.deepEqual(assembled.messages, history.slice(2));
});

test('oversized summary input trims oldest turns and uses the available input window for recent history', async () => {
  const model = {...profile, contextWindow: 7_000, maxOutputTokens: 1_000};
  const history = [
    user('FIRST-' + 'a'.repeat(11_000)), reply('first complete'),
    user('SECOND-' + 'b'.repeat(11_000)), reply('second complete'),
    user('THIRD-' + 'c'.repeat(11_000)), reply('third complete'),
    user('current question'),
  ];
  const inputs: string[] = [];
  const assembled = await assemble(prompt, [], history, undefined, model, async (system, messages) => {
    assert(estimate(system, [], messages, false) <= model.contextWindow - model.maxOutputTokens);
    assert.equal(messages[0].role, 'user');
    if (messages[0].role === 'user') inputs.push(messages[0].text);
    return summary;
  }, noHook);
  assert.equal(assembled.checkpoint?.through, 4);
  assert.equal(inputs.length, 1);
  assert(!inputs[0].includes('FIRST-'));
  assert(inputs[0].includes('SECOND-'));
  assert.match(assembled.checkpoint!.summary, /裁剪/);
  assert.deepEqual(assembled.messages, history.slice(4));
});

test('summary failures preserve fitting history unless compaction is forced', async () => {
  for (const summarize of [
    async () => { throw new Error('model unavailable'); },
    async () => '  ',
    async () => 'oversized summary '.repeat(10_000),
  ]) {
    const history = longConversation();
    const before = estimate(prompt, [], history);
    assert(before > (profile.contextWindow - profile.maxOutputTokens) * 0.8);
    assert(before <= profile.contextWindow - profile.maxOutputTokens);
    const assembled = await assemble(prompt, [], history, undefined, profile, summarize, noHook);
    assert.equal(assembled.checkpoint, undefined);
    assert.deepEqual(assembled.messages, history);
    const forced = await assemble(prompt, [], history, undefined, profile, summarize, noHook, 0, true);
    assert(forced.checkpoint);
    assert.match(forced.checkpoint.summary, /裁剪/);
    assert.deepEqual(forced.messages, history.slice(forced.checkpoint.through));
    const smaller = {...profile, contextWindow: 7_000};
    const overflowing = await assemble(prompt, [], history, undefined, smaller, summarize, noHook);
    assert(overflowing.checkpoint);
    assert.match(overflowing.checkpoint.summary, /裁剪/);
    assert(estimate(overflowing.context, [], overflowing.messages) <= smaller.contextWindow - smaller.maxOutputTokens);
  }
});

test('a too-large old turn falls back to trimming when the input cannot fit', async () => {
  const history = [user('x'.repeat(80_000)), reply('complete'), user('current')];
  let calls = 0;
  const assembled = await assemble(prompt, [], history, undefined, profile, async () => { calls++; return summary; }, noHook);
  assert.equal(calls, 0);
  assert.equal(assembled.checkpoint?.through, 2);
  assert.match(assembled.checkpoint!.summary, /裁剪/);
  assert.deepEqual(assembled.messages, history.slice(2));
});

test('forced compaction advances past an existing checkpoint after an overflow retry', async () => {
  const history = longConversation();
  const first = await assemble(prompt, [], history, undefined, profile, async () => summary, noHook);
  assert(first.checkpoint);
  const forced = await assemble(prompt, [], history, first.checkpoint, profile, async () => summary, noHook, 0, true);
  assert(forced.checkpoint && forced.checkpoint.through > first.checkpoint.through);
  assert.deepEqual(forced.messages, history.slice(forced.checkpoint.through));
});

test('cancellation propagates during compaction', async () => {
  const abort = new DOMException('cancelled', 'AbortError');
  await assert.rejects(assemble(prompt, [], longConversation(), undefined, profile, async () => { throw abort; }, noHook),
    {name: 'AbortError'});
});

test('preflight rejects an oversized current input but allows one above the proactive threshold', async () => {
  const model = {...profile, contextWindow: 1_100, maxOutputTokens: 100};
  const current = [user('x'.repeat(2_500))];
  const size = estimate(prompt, [], current);
  assert(size > 800 && size <= 1_000);
  let calls = 0;
  const assembled = await assemble(prompt, [], current, undefined, model, async () => { calls++; return summary; }, noHook);
  assert.equal(calls, 0);
  assert.equal(assembled.checkpoint, undefined);
  assert.deepEqual(assembled.messages, current);

  const tooLarge = [user('x'.repeat(50_000)), toolCall('current'), result('current', 'done')];
  await assert.rejects(assemble(prompt, [], tooLarge, undefined, profile,
    async () => { calls++; return summary; }, async () => { calls++; }), /当前输入.*超出.*缩短输入/);
  assert.equal(calls, 0);
  const image: History = {role: 'user', text: 'image', files: [{id: 'image', name: 'image.png', mediaType: 'image/png', size: 10}]};
  await assert.rejects(assemble(prompt, [], [image], undefined, model, async () => summary, noHook), /当前输入.*超出/);
  const withoutImages = await assemble(prompt, [], [image], undefined,
    {...model, capabilities: {...model.capabilities, images: false}}, async () => summary, noHook);
  assert.deepEqual(withoutImages.messages, [image]);
  const file: History = {role: 'user', text: 'read', files: [{id: 'file', name: 'n'.repeat(1_900), mediaType: 'text/plain', size: 10}]};
  const hydrated = {...file, attachments: [], text: `${file.text}\n附件：${file.files![0].name}（text/plain，ID file）。通过 attachment_read 读取文本附件。`};
  assert.equal(estimate(prompt, [], [file]), estimate(prompt, [], [hydrated]));
  await assert.rejects(assemble(prompt, [], [file], undefined, model, async () => summary, noHook), /当前输入.*超出/);
});

function cycle(id: string, size = 4_200): History[] {
  return [toolCall(id), {role: 'tool', results: [{id, content: id + 'x'.repeat(size), output: {id: 'output-' + id, length: size}}]}];
}

function assertToolPairs(messages: History[]) {
  for (const [index, message] of messages.entries()) {
    if (message.role === 'assistant' && message.calls.length) {
      const next = messages[index + 1];
      assert(next?.role === 'tool');
      assert.deepEqual(next.results.map(item => item.id), message.calls.map(item => item.id));
    }
    if (message.role === 'tool') assert(messages[index - 1]?.role === 'assistant');
  }
}

test('the proposed compactor cut is legal even when only the current tool cycle can be summarized', async () => {
  const owner = user('current request');
  const history = [owner, ...cycle('active', 22_000)];
  const assembled = await assemble(prompt, [], history, undefined, profile, async () => summary, noHook, 0, false, {
    signal: new AbortController().signal,
    async dispatch(task) {
      const input = await task.payload('example') as {through: number; boundaries: number[]};
      assert.deepEqual(input.boundaries, [3]);
      assert.equal(input.through, 3);
      return task.resolve({through: input.through, summary, state: {private: true}}, 'example');
    },
    hydrateAndVerify: async () => [{role: 'user', text: 'current request'}],
  });
  assert.deepEqual(assembled.messages, [owner]);
  assert.deepEqual(assembled.checkpoint?.activeInputs, [owner]);
  assert.deepEqual(assembled.checkpoint?.toolOutputs, [{id: 'output-active', length: 22_000}]);

  const resumed = await assemble(prompt, [], [], assembled.checkpoint, profile, async () => summary, noHook, 3, true, {
    signal: new AbortController().signal,
    async dispatch(task) {
      const input = await task.payload('other') as {previous: Record<string, unknown>};
      assert.equal(input.previous.summary, summary);
      assert(!Object.hasOwn(input.previous, 'state'));
      return task.resolve({through: 3, summary: 'shorter'}, 'other');
    },
    hydrateAndVerify: async () => [{role: 'user', text: 'current request'}],
  });
  assert.equal(resumed.checkpoint?.pluginId, 'other');
  assert.deepEqual(resumed.messages, [owner]);
});

test('a previous checkpoint still advances across new tool cycles, with a clean index-preserving payload', async () => {
  const large = 'n'.repeat(1_100_000);
  const call: History = {role: 'assistant', text: 'semantic', calls: [{id: 'one', name: 'read', args: {}}],
    usage: {input: 1, output: 2}, thinking: large, native: {model: 'test', protocol: profile.protocol, route: '', snapshot: '', content: large}};
  const history = [user('owner'), call, result('one', 'x'.repeat(54000))];
  const previous = {through: 7, at: 1, summary: 'before'};
  const hooks: number[] = [];
  const assembled = await assemble(prompt, [], history, previous, {...profile, contextWindow: 12000},
    async () => summary, async info => { hooks.push(info.through); }, 7, false, {
      signal: new AbortController().signal,
      async dispatch(task) {
        const input = await task.payload('test') as {through: number; history: Record<string, unknown>[]};
        assert.equal(input.through, 10);
        assert.deepEqual(hooks, [10]);
        assert.deepEqual(input.history.map(item => item.role), ['user', 'assistant', 'tool']);
        for (const key of ['native', 'usage', 'thinking']) assert(!Object.hasOwn(input.history[1], key));
        assert(JSON.stringify(input).length < 30000);
        assert.equal(call.native?.content, large);
        return task.resolve({through: input.through, summary}, 'test');
      },
      hydrateAndVerify: async () => [{role: 'user', text: 'owner'}],
    });
  assert(assembled.checkpoint && !Object.hasOwn(assembled.checkpoint, 'state'));
});

test('active-turn compaction retains owner input, recent whole cycles and output references across resume and fork', async () => {
  const model = {...profile, contextWindow: 8_000, maxOutputTokens: 1_000};
  const owner: History = {role: 'user', text: 'Keep this exact owner intent',
    source: {kind: 'owner', channelId: 'test', at: 1},
    files: [{id: 'image', name: 'image.png', mediaType: 'image/png', size: 10}]};
  const event: History = {role: 'event', text: 'Latest work event'};
  const history = [user('older turn'), reply('finished'), owner, event, ...cycle('one'), ...cycle('two'),
    ...cycle('three'), ...cycle('four'), ...cycle('five')];
  const previous = {through: 15, summary: 'earlier checkpoint', at: 1, toolOutputs: [{id: 'prior', length: 12}]};
  const hooks: {from: number; through: number; estimate: number}[] = [];
  let request = '';
  const assembled = await assemble(prompt, [], history, previous, model, async (system, input) => {
    assert(estimate(system, [], input, false) <= model.contextWindow - model.maxOutputTokens);
    assert(input[0].role === 'user');
    request = input[0].text;
    return summary;
  }, async details => { hooks.push(details); }, 15);
  const checkpoint = assembled.checkpoint!;
  const cut = checkpoint.through - 15;
  assert(cut > 2 && cut < history.length);
  assert.deepEqual(hooks, [{from: 15, through: checkpoint.through, estimate: hooks[0].estimate}]);
  assert(request.includes('older turn') && request.includes('Keep this exact owner intent'));
  assert.deepEqual(checkpoint.activeInputs, [owner, event]);
  assert.deepEqual(assembled.messages, [owner, event, ...history.slice(cut)]);
  assertToolPairs(assembled.messages);
  assert(assembled.messages.some(message => message.role === 'tool' && message.results[0].id === 'five'));
  const removedIds = history.slice(0, cut).flatMap(message => message.role === 'tool' ? message.results.map(item => item.output!.id) : []);
  assert.deepEqual(checkpoint.toolOutputs?.map(item => item.id), ['prior', ...removedIds]);
  assert(estimate(assembled.context, [], assembled.messages) <= model.contextWindow - model.maxOutputTokens);

  const remaining = history.slice(cut), roomy = {...model, contextWindow: 100_000};
  assert.deepEqual(previewAssembly(prompt, remaining, checkpoint).messages, assembled.messages);
  const resumed = await assemble(prompt, [], remaining, checkpoint, roomy, async () => summary, noHook, checkpoint.through);
  assert.deepEqual(resumed.messages, assembled.messages);
  const fork = await assemble(prompt, [], remaining, {...checkpoint, through: 0}, roomy, async () => summary, noHook);
  assert.deepEqual(fork.messages, assembled.messages);

  const extended = [...remaining, ...cycle('six'), ...cycle('seven'), ...cycle('eight')];
  const again = await assemble(prompt, [], extended, checkpoint, model, async () => summary, noHook, checkpoint.through);
  assert(again.checkpoint && again.checkpoint.through > checkpoint.through);
  assert.deepEqual(again.checkpoint.activeInputs, [owner, event]);
  assert(again.checkpoint.toolOutputs?.some(output => output.id === 'output-one'));
  assertToolPairs(again.messages);
  assert(estimate(again.context, [], again.messages) <= model.contextWindow - model.maxOutputTokens);
});

test('compaction keeps the latest owner input when it advances over multiple inputs', async () => {
  const model = {...profile, contextWindow: 5_000, maxOutputTokens: 1_000};
  const latest = user('updated owner request');
  const history = [user('earlier request'), ...cycle('one'), ...cycle('two'), latest,
    ...cycle('three'), ...cycle('four'), ...cycle('five')];
  const assembled = await assemble(prompt, [], history, undefined, model, async () => summary, noHook);
  assert(assembled.checkpoint && assembled.checkpoint.through > history.indexOf(latest));
  assert.deepEqual(assembled.checkpoint.activeInputs, [latest]);
  assert.equal(assembled.messages.filter(message => message.role === 'user' && message.text === 'updated owner request').length, 1);
  assertToolPairs(assembled.messages);
  assert(assembled.messages.some(message => message.role === 'tool' && message.results[0].id === 'five'));
});

test('an incomplete assistant reply does not end the active turn', async () => {
  const model = {...profile, contextWindow: 5_800, maxOutputTokens: 1_000};
  const owner = user('retain the active owner request');
  const partial: History = {role: 'assistant', text: 'unfinished', calls: [], incomplete: true};
  const event: History = {role: 'event', text: 'resume the same turn'};
  const history = [owner, ...cycle('one', 3_000), partial, event, ...cycle('two', 3_000),
    ...cycle('three', 3_000), ...cycle('four', 3_000), ...cycle('five', 3_000)];
  assert.doesNotThrow(() => assertGenerationInput([owner, partial, ...cycle('one')]));
  let request = '';
  const assembled = await assemble(prompt, [], history, undefined, model, async (_system, input) => {
    if (input[0].role === 'user') request = input[0].text;
    return summary;
  }, noHook);
  assert(assembled.checkpoint && assembled.checkpoint.through > history.indexOf(event));
  assert(request.includes('"incomplete":true'));
  assert.deepEqual(assembled.checkpoint.activeInputs, [owner, event]);
  assertToolPairs(assembled.messages);
  assert(assembled.messages.some(message => message.role === 'tool' && message.results[0].id === 'five'));
});

test('a later turn replaces retained active input after the previous turn finishes', async () => {
  const model = {...profile, contextWindow: 5_000, maxOutputTokens: 1_000};
  const first = [user('old active request'), ...cycle('one'), ...cycle('two'), ...cycle('three'), ...cycle('four')];
  const initial = await assemble(prompt, [], first, undefined, model, async () => summary, noHook);
  assert(initial.checkpoint?.activeInputs?.length);
  const next = user('new active request');
  const history = [...first.slice(initial.checkpoint.through), reply('old turn finished'), next,
    ...cycle('five'), ...cycle('six'), ...cycle('seven'), ...cycle('eight')];
  const assembled = await assemble(prompt, [], history, initial.checkpoint, model, async () => summary, noHook, initial.checkpoint.through);
  assert(assembled.checkpoint);
  assert(!assembled.messages.some(message => message.role === 'user' && message.text === 'old active request'));
  assert(assembled.messages.some(message => message.role === 'user' && message.text === 'new active request'));
  assertToolPairs(assembled.messages);
});

test('multi-call cycles stay complete and preserve result order after compaction', async () => {
  const model = {...profile, contextWindow: 4_500, maxOutputTokens: 1_000};
  const calls = [{id: 'a', name: 'read', args: {}}, {id: 'b', name: 'read', args: {}}];
  const history: History[] = [user('current task'), ...cycle('one'), ...cycle('two'), ...cycle('three'),
    {role: 'assistant', text: '', calls}, {role: 'tool', results: [{id: 'b', content: 'second'}, {id: 'a', content: 'first'}]}];
  const assembled = await assemble(prompt, [], history, undefined, model, async () => summary, noHook);
  assert(assembled.checkpoint);
  assertToolPairs(assembled.messages);
  const last = assembled.messages.at(-1);
  assert(last?.role === 'tool');
  assert.deepEqual(last.results.map(item => item.id), ['a', 'b']);
});

test('an oversized tool cycle can be trimmed as a whole and keeps its output reference', async () => {
  const model = {...profile, contextWindow: 3_000, maxOutputTokens: 500};
  const history = [user('current task'), ...cycle('huge', 50_000)];
  let calls = 0;
  const assembled = await assemble(prompt, [], history, undefined, model, async () => { calls++; return summary; }, noHook);
  assert.equal(calls, 0);
  assert.equal(assembled.checkpoint?.through, 3);
  assert.match(assembled.checkpoint!.summary, /裁剪/);
  assert.deepEqual(assembled.checkpoint!.toolOutputs, [{id: 'output-huge', length: 50_000}]);
  assert.deepEqual(assembled.checkpoint!.activeInputs, [history[0]]);
  assert.deepEqual(assembled.messages, [history[0]]);
  assert(estimate(assembled.context, [], assembled.messages) <= model.contextWindow - model.maxOutputTokens);
});

test('a partial tool cycle is never crossed to fit a window', async () => {
  const model = {...profile, contextWindow: 2_000, maxOutputTokens: 500};
  const history = [user('current task'), toolCall('missing'), ...cycle('later', 15_000)];
  await assert.rejects(assemble(prompt, [], history, undefined, model, async () => summary, noHook), /压缩历史后.*超出/);
});

test('a prior checkpoint can shrink after switching to a smaller model, including when the summary fails', async () => {
  const model = {...profile, contextWindow: 4_000, maxOutputTokens: 1_000};
  const previous = {through: 8, summary: 'old '.repeat(1_000), at: 1};
  const history = [user('current input')];
  const assembled = await assemble(prompt, [], history, previous, model, async (_system, messages) => {
    assert(messages[0].role === 'user' && messages[0].text.includes(previous.summary));
    return summary;
  }, noHook, 8, true);
  assert.equal(assembled.checkpoint?.through, 8);
  assert.equal(assembled.checkpoint?.summary, summary);
  const failed = await assemble(prompt, [], history, previous, model, async () => { throw new Error('offline'); }, noHook, 8, true);
  assert.equal(failed.checkpoint?.through, 8);
  assert.match(failed.checkpoint!.summary, /裁剪/);
  assert.deepEqual(failed.messages, history);
});

test('repairs missing or out-of-order tool results without changing native continuation', async () => {
  const calls = [{id: 'one', name: 'read', args: {}}, {id: 'two', name: 'read', args: {}}];
  const native = nativeContinuation(profile, '', calls, {reasoning_content: 'native thinking'});
  const assistant: History = {role: 'assistant', text: '', calls, native};
  const history: History[] = [user('work'), assistant,
    {role: 'tool', results: [{id: 'two', content: 'two'}, {id: 'orphan', content: 'unmatched'}]}];
  const assembled = await assemble(prompt, [], history, undefined, profile, async () => summary, noHook);
  const repaired = assembled.messages[2];
  assert(repaired.role === 'tool');
  assert.deepEqual(repaired.results.map(item => item.id), ['one', 'two']);
  assert.equal(repaired.results[0].error, true);
  assert.equal((assembled.messages[1] as typeof assistant).native, native);
  assert(assembled.messages.some(message => message.role === 'user' && message.text.includes('unmatched')));
  assert.equal((history[2] as Extract<History, {role: 'tool'}>).results.length, 2);
  const wire = buildRequest(profile, {system: prompt, messages: assembled.messages as Message[], tools: []}).body.messages as
    {role: string; reasoning_content?: string; tool_call_id?: string}[];
  assert.equal(wire.find(message => message.role === 'assistant')?.reasoning_content, 'native thinking');
  assert.deepEqual(wire.filter(message => message.role === 'tool').map(message => message.tool_call_id), ['one', 'two']);
  assert.deepEqual(previewAssembly(prompt, history).messages, assembled.messages);
  assert.throws(() => assertGenerationInput(history), /配对/);
});

test('tool previews retain up to 28,000 characters and preserve paged results', () => {
  const plain = [toolCall('a'), result('a', 'z'.repeat(29_000))];
  const clipped = clipTools(plain)[1];
  assert(clipped.role === 'tool' && clipped.results[0].content.includes('省略 1000 字符'));
  const paged: History[] = [{role: 'assistant', text: '', calls: [{id: 'p', name: 'read', args: {}}]},
    result('p', JSON.stringify({text: 'x'.repeat(30_000), nextOffset: 30_000}))];
  assert.deepEqual(clipTools(paged), paged);
});
