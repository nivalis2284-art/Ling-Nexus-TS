import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { ModelGateway, validateProfile } from '../src/model/index.js';
import type { GenerateInput, Message, ModelProfile, Protocol, TokenUsage } from '../src/model/index.js';
import { embeddingConfig, generationConfig, providerUrl } from '../src/core/providers.js';

const profile = (protocol: Protocol, overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  id: 'personal', protocol, baseUrl: 'https://example.test/v1', model: 'model-one',
  contextWindow: 32000, maxOutputTokens: 2048, ...overrides,
});

const input = (messages: Message[] = []): GenerateInput => ({
  system: { static: ['owner principles', 'identity'], dynamic: ['current time'] },
  messages,
  tools: [{ name: 'calculate', description: 'Calculate a result', inputSchema: { type: 'object' } }],
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function events(parts: unknown[], chunkSize = 13): Response {
  const payload = parts.map((part) => part === '[DONE]'
    ? 'data: [DONE]\r\n\r\n'
    : `event: ${(part as { type?: string }).type ?? 'message'}\r\ndata: ${JSON.stringify(part)}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(payload);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) controller.enqueue(bytes.slice(offset, offset + chunkSize));
      controller.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

function mock(responses: Response[]) {
  const requests: { url: string; headers: Headers; body: Record<string, any> }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    const response = responses.shift();
    if (!response) throw new Error('unexpected extra request');
    return response;
  };
  return { requests, gateway: new ModelGateway(fetcher) };
}

test('malformed streamed Anthropic parameters yield a paired error with replayable signed thinking', async () => {
  const server = mock([events([
    {type: 'content_block_start', index: 0, content_block: {type: 'thinking', thinking: 'Checking', signature: 'signed'}},
    {type: 'content_block_stop', index: 0},
    {type: 'content_block_start', index: 1, content_block: {type: 'tool_use', id: 'call-1', name: 'calculate', input: {}}},
    {type: 'content_block_delta', index: 1, delta: {type: 'input_json_delta', partial_json: '{"code":'}},
    {type: 'content_block_stop', index: 1},
    {type: 'message_delta', delta: {stop_reason: 'tool_use'}},
    {type: 'message_stop'},
  ]), json({content: [{type: 'text', text: 'Retried'}], stop_reason: 'end_turn'})]);
  const model = profile('anthropic_messages');
  const user: Message = {role: 'user', text: 'Calculate'};
  const answer = await server.gateway.generate(model, '', input([user]));
  assert.equal(answer.calls[0].id, 'call-1');
  assert.match(answer.calls[0].inputError ?? '', /invalid tool argument JSON/);
  await server.gateway.generate(model, '', input([user, answer, {role: 'tool', results: [{id: 'call-1', content: 'Invalid arguments', error: true}]}]));
  const replay = server.requests[1].body.messages;
  assert.equal(replay[1].content[0].signature, 'signed');
  assert.deepEqual(replay[1].content[1].input, {});
  assert.equal(replay[2].content[0].is_error, true);
});

test('empty Anthropic and Chat tool argument strings decode as no-argument objects', async () => {
  const call = {id: 'call-empty', name: 'calculate', args: {}};
  const chatTool = {index: 0, id: call.id, type: 'function', function: {name: call.name, arguments: ''}};
  const server = mock([events([
    {type: 'content_block_start', index: 0, content_block: {type: 'tool_use', id: call.id, name: call.name, input: {}}},
    {type: 'content_block_delta', index: 0, delta: {type: 'input_json_delta', partial_json: ''}},
    {type: 'content_block_stop', index: 0},
    {type: 'message_stop'},
  ]), events([{choices: [{delta: {tool_calls: [chatTool]}, finish_reason: 'tool_calls'}]}]),
  json({choices: [{message: {tool_calls: [chatTool]}, finish_reason: 'tool_calls'}]})]);
  for (const protocol of ['anthropic_messages', 'openai_chat_completions', 'openai_chat_completions'] as const) {
    const answer = await server.gateway.generate(profile(protocol), '', input());
    assert.deepEqual(answer.calls, [call]);
  }
});

test('deadlines are optional, reset on stream activity, and remain cancellable', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const encode = (part: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(part)}\n\n`);
  const chat = (delta: Record<string, string>) => ({choices: [{delta}]});
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const gateway = new ModelGateway(async () => {
    return new Response(new ReadableStream({start(controller) {stream = controller;}}),
      {headers: {'content-type': 'text/event-stream'}});
  });
  const controller = new AbortController();
  const unlimited = gateway.generate(profile('openai_chat_completions'), '', {...input(), signal: controller.signal});
  const cancelled = assert.rejects(unlimited, {name: 'AbortError'});
  await flush();
  t.mock.timers.tick(500_000);
  controller.abort();
  await cancelled;

  const stalled = gateway.generate(profile('openai_chat_completions', {timeoutMs: 1_000}), '', input());
  await flush();
  stream.enqueue(encode(chat({content: 'partial'})));
  await flush();
  t.mock.timers.tick(900);
  stream.enqueue(new TextEncoder().encode(': heartbeat\r\n\r\n'));
  await flush();
  t.mock.timers.tick(900);
  stream.enqueue(encode(chat({reasoning_content: 'thought'})));
  await flush();
  t.mock.timers.tick(1_000);
  assert.deepEqual(await stalled, {role: 'assistant', text: 'partial', thinking: 'thought', calls: [], incomplete: true});
});

test('Anthropic streams text, signed thinking and tool JSON, and merges adjacent roles', async () => {
  const server = mock([events([
    { type: 'message_start', message: { content: [], usage: {
      input_tokens: 16, cache_read_input_tokens: 23, cache_creation_input_tokens: 7, output_tokens: 1,
    } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'private ', signature: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '你好' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-2', name: 'calculate', input: {} } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"n":' } },
    { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '2}' } },
    { type: 'content_block_stop', index: 2 },
    { type: 'content_block_start', index: 3, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'thinking_delta', thinking: 'Follow ' } },
    { type: 'content_block_delta', index: 3, delta: { type: 'thinking_delta', thinking: 'up' } },
    { type: 'content_block_stop', index: 3 },
    { type: 'content_block_start', index: 4, content_block: { type: 'redacted_thinking', data: 'sealed' } },
    { type: 'content_block_stop', index: 4 },
    { type: 'message_delta', delta: {}, usage: { input_tokens: 17, output_tokens: 4 } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {
      cache_read_input_tokens: null, cache_creation_input_tokens: 8, output_tokens: 10,
    } },
    { type: 'message_stop' },
  ], 2)]);
  const received: string[] = [];
  const thinking: string[] = [];
  const settings = profile('anthropic_messages', { promptCache: true, temperature: 0.5, topP: 0.8, effort: 'high' });
  const result = await server.gateway.generate(settings, 'secret', {
    ...input([
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'checking', calls: [{ id: 'call-1', name: 'calculate', args: { n: 1 } }] },
      { role: 'tool', results: [{ id: 'call-1', content: '1' }] },
      { role: 'user', text: 'also this' },
    ]),
    onDelta: (text) => received.push(text),
    onThinkingDelta: (text) => thinking.push(text),
  });
  assert.equal(result.text, '你好');
  assert.equal(result.thinking, 'private thought\n\nFollow up');
  assert.deepEqual(result.usage, { input: 48, output: 10, cacheRead: 23, cacheWrite: 8 });
  assert.deepEqual(result.calls, [{ id: 'call-2', name: 'calculate', args: { n: 2 } }]);
  assert.deepEqual(received, ['你好']);
  assert.deepEqual(thinking, ['private ', 'thought', '\n\n', 'Follow ', 'up']);
  const request = server.requests[0];
  assert.equal(request.url, 'https://example.test/v1/messages');
  assert.equal(request.headers.get('x-api-key'), 'secret');
  assert.deepEqual(request.body.messages.map((m: any) => m.role), ['user', 'assistant', 'user']);
  assert.deepEqual(request.body.messages[2].content.map((block: any) => block.type), ['tool_result', 'text']);
  assert.deepEqual(request.body.system.map((block: any) => block.text), ['owner principles', 'identity', 'current time']);
  assert.deepEqual(request.body.system[1].cache_control, { type: 'ephemeral' });
  assert.equal(request.body.system[2].cache_control, undefined);
  assert.deepEqual(request.body.output_config, { effort: 'high' });
  assert.equal(request.body.temperature, 0.5);
  assert.equal(request.body.top_p, 0.8);
  assert.equal((result.native?.content as any[])[0].signature, 'signed');
});

test('generation preserves same-origin POST redirects and rejects cross-origin redirects', async () => {
  const server = mock([
    new Response(null, {status: 307, headers: {location: '/same-origin'}}),
    new Response(null, {status: 308, headers: {location: 'https://other.test/messages'}}),
    new Response(null, {status: 307, headers: {location: 'https://example.test/final'}}),
    json({content: [{type: 'text', text: 'done'}], stop_reason: 'end_turn'}),
  ]);
  await assert.rejects(server.gateway.generate(profile('anthropic_messages'), 'secret', input()), /请直接配置目标地址/);
  assert.deepEqual(server.requests.map(({headers}) => headers.get('x-api-key')), ['secret', 'secret']);
  assert.deepEqual(server.requests.map(({body}) => body), Array(2).fill(server.requests[0].body));
});

test('Chat Completions assembles streamed tool fragments, replays same-route reasoning and keeps portable history', async () => {
  const server = mock([
    events([
      { choices: [{ index: 0, delta: { content: 'working ', reasoning_content: 'think' }, finish_reason: null }], usage: null },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'calculate', arguments: '{"n":' } }] } }] },
      { choices: [{ index: 0, delta: { content: 'now', reasoning_content: 'ing', tool_calls: [{ index: 0, function: { arguments: '3}' } }] }, finish_reason: 'tool_calls' }] },
      { choices: [], usage: {
        prompt_tokens: 133, completion_tokens: 11, total_tokens: 144,
        prompt_tokens_details: { cached_tokens: 110, cache_write_tokens: 0 },
      } },
      '[DONE]',
    ]),
    json({ choices: [{ message: { content: 'done', tool_calls: [] }, finish_reason: 'stop' }] }),
    json({ choices: [{ message: { content: 'done', tool_calls: [] }, finish_reason: 'stop' }] }),
  ]);
  const settings = profile('openai_chat_completions', {
    baseUrl: 'https://api.openai.com/v1', promptCache: true, effort: 'medium',
  });
  let visible = '';
  const thinking: string[] = [];
  const result = await server.gateway.generate(settings, 'key', {
    ...input([{ role: 'user', text: 'go' }]),
    onDelta: (chunk) => { visible += chunk; },
    onThinkingDelta: (chunk) => thinking.push(chunk),
  });
  assert.equal(visible, 'working now');
  assert.equal(result.thinking, 'thinking');
  assert.deepEqual(thinking, ['think', 'ing']);
  assert.deepEqual(result.usage, { input: 133, output: 11, cacheRead: 110, cacheWrite: 0 });
  assert.deepEqual(result.calls, [{ id: 'call-1', name: 'calculate', args: { n: 3 } }]);
  const history: Message[] = [{ ...result, thinking: 'local display text' }, { role: 'tool', results: [{ id: 'call-1', content: '3' }] }];
  await server.gateway.generate(settings, 'key', input(history));
  await server.gateway.generate({ ...settings, model: 'another' }, 'key', input(history));
  const same = server.requests[1].body.messages[3];
  const changed = server.requests[2].body.messages[3];
  assert.equal(same.reasoning_content, 'thinking');
  assert.equal(changed.reasoning_content, undefined);
  for (const wire of [same, changed]) {
    assert.equal(wire.thinking, undefined);
    assert.equal(wire.usage, undefined);
  }
  assert.equal(changed.content, 'working now');
  assert.deepEqual(JSON.parse(changed.tool_calls[0].function.arguments), { n: 3 });
  assert.equal(server.requests[0].body.reasoning_effort, 'medium');
  assert.equal(server.requests[0].body.prompt_cache_key, 'nexus:personal');
  assert.deepEqual(server.requests[0].body.stream_options, { include_usage: true });
});

test('Responses preserves completed encrypted reasoning on the same route and retains calls after route changes', async () => {
  const reasoning = { type: 'reasoning', id: 'r1', summary: [{ type: 'summary_text', text: 'Plan the calculation' }], encrypted_content: 'sealed' };
  const message = { type: 'message', role: 'assistant', id: 'm1', content: [{ type: 'output_text', text: '准备' }] };
  const call = { type: 'function_call', id: 'f1', call_id: 'c1', name: 'calculate', arguments: '{"n":4}' };
  const server = mock([
    events([
      { type: 'response.created', response: { usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Plan the ' },
      { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'calculation' },
      { type: 'response.reasoning_summary_text.done', output_index: 0, summary_index: 0, text: 'Plan the calculation' },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_text.delta', delta: '准' },
      { type: 'response.output_text.delta', delta: '备' },
      { type: 'response.output_item.done', output_index: 1, item: message },
      { type: 'response.output_item.done', output_index: 2, item: call },
      { type: 'response.completed', response: { status: 'completed', output: [reasoning, message, call], usage: {
        input_tokens: 41, output_tokens: 18, input_tokens_details: { cached_tokens: 6, cache_write_tokens: 7 },
      } } },
    ]),
    json({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }),
    json({ status: 'completed', output: [] }),
    json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
  ]);
  const settings = profile('openai_responses', { baseUrl: 'http://localhost:9000/v1', effort: 'high' });
  let displayed = '';
  const thinking: string[] = [];
  const result = await server.gateway.generate(settings, 'key', {
    ...input([{ role: 'user', text: 'go' }]),
    onDelta: (chunk) => { displayed += chunk; },
    onThinkingDelta: (chunk) => thinking.push(chunk),
  });
  assert.equal(displayed, '准备');
  assert.equal(result.thinking, 'Plan the calculation');
  assert.deepEqual(thinking, ['Plan the ', 'calculation']);
  assert.deepEqual(result.usage, { input: 41, output: 18, cacheRead: 6, cacheWrite: 7 });
  assert.deepEqual(result.calls, [{ id: 'c1', name: 'calculate', args: { n: 4 } }]);
  const history: Message[] = [result, { role: 'tool', results: [{ id: 'c1', content: '4' }] }];
  await server.gateway.generate(settings, 'key', input(history));
  await server.gateway.generate({ ...settings, baseUrl: 'http://localhost:9001/v1' }, 'key', input(history));
  await server.gateway.generate(profile('anthropic_messages'), 'key', input(history));
  assert.deepEqual(server.requests[1].body.input[3], reasoning);
  assert.equal(server.requests[2].body.input.some((item: any) => item.type === 'reasoning'), false);
  for (const request of server.requests.slice(1)) {
    assert.doesNotMatch(JSON.stringify(request.body), /"thinking":|"usage":/);
  }
  assert.doesNotMatch(JSON.stringify(server.requests[2].body), /Plan the calculation|sealed/);
  assert.doesNotMatch(JSON.stringify(server.requests[3].body), /Plan the calculation|sealed/);
  assert.equal(server.requests[2].body.input[3].content[0].text, '准备');
  assert.equal(server.requests[2].body.input[4].call_id, 'c1');
  assert.equal(server.requests[3].body.messages[0].content[0].text, '准备');
  assert.equal(server.requests[3].body.messages[0].content[1].id, 'c1');
  assert.equal(server.requests[0].body.store, false);
  assert.deepEqual(server.requests[0].body.reasoning, { effort: 'high' });
});

test('Responses assembles event-only thinking by item and part without changing native replay', async () => {
  const first = { type: 'reasoning', id: 'r1', summary: [], encrypted_content: 'sealed-first' };
  const second = { type: 'reasoning', id: 'r2', summary: [{ type: 'summary_text', text: 'Condensed detail' }], encrypted_content: 'sealed-second' };
  const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Answer' }] };
  const output = [first, second, message];
  const server = mock([events([
    { type: 'response.created', response: { usage: { input_tokens: 0, output_tokens: 0 } } },
    { type: 'response.reasoning_summary_part.done', output_index: 0, summary_index: 1, part: { type: 'summary_text', text: 'Second part' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'First ' },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'part' },
    { type: 'response.reasoning_text.delta', output_index: 1, content_index: 0, delta: 'Full detail' },
    { type: 'response.reasoning_text.done', output_index: 1, content_index: 0, text: 'Full detail' },
    { type: 'response.reasoning_text.delta', output_index: 1, content_index: 1, delta: 'Further detail' },
    { type: 'response.output_item.done', output_index: 0, item: first },
    { type: 'response.output_item.done', output_index: 1, item: second },
    { type: 'response.completed', response: { status: 'completed', output } },
  ])]);
  const visible: string[] = [];
  const thinking: string[] = [];
  const result = await server.gateway.generate(profile('openai_responses'), '', {
    ...input(), onDelta: (text) => visible.push(text), onThinkingDelta: (text) => thinking.push(text),
  });
  assert.equal(result.thinking, 'First part\n\nSecond part\n\nFull detail\n\nFurther detail');
  assert.deepEqual(thinking, ['Second part', '\n\n', 'First ', 'part', '\n\n', 'Full detail', '\n\n', 'Further detail']);
  assert.equal(result.usage, undefined);
  assert.deepEqual(result.native?.content, output);
  assert.deepEqual(visible, ['Answer']);
});

test('Responses emits one readable representation and reconciles completed snapshots', async () => {
  const reasoning = {
    type: 'reasoning',
    content: [{ type: 'reasoning_text', text: 'Full thought' }],
    summary: [{ type: 'summary_text', text: 'Short summary' }],
    encrypted_content: 'sealed',
  };
  const full = { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'Full ' };
  const summary = { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'Short summary' };
  for (const [first, second, expected] of [
    [full, summary, ['Full ', 'thought']],
    [summary, full, ['Short summary']],
  ] as const) {
    const server = mock([events([
      first, second,
      { type: 'response.reasoning_text.done', output_index: 0, content_index: 0, text: 'Full thought' },
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.completed', response: { status: 'completed', output: [reasoning] } },
    ])]);
    const thinking: string[] = [];
    const result = await server.gateway.generate(profile('openai_responses'), '', {
      ...input(), onThinkingDelta: (text) => thinking.push(text),
    });
    assert.deepEqual(thinking, expected);
    assert.equal(result.thinking, 'Full thought');
  }

  const server = mock([events([
    { type: 'response.completed', response: { status: 'completed', output: [reasoning] } },
  ])]);
  const thinking: string[] = [];
  await server.gateway.generate(profile('openai_responses'), '', {
    ...input(), onThinkingDelta: (text) => thinking.push(text),
  });
  assert.deepEqual(thinking, ['Full thought']);
});

test('thinking deltas are delivered while the provider stream is still open', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(stream) { controller = stream; } });
  const server = mock([new Response(body, { headers: { 'content-type': 'text/event-stream' } })]);
  const thinking: string[] = [];
  const pending = server.gateway.generate(profile('anthropic_messages'), '', {
    ...input(), onThinkingDelta: (text) => thinking.push(text),
  });
  const send = (event: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
  send({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
  send({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'in progress' } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(thinking, ['in progress']);
  send({ type: 'content_block_stop', index: 0 });
  send({ type: 'message_stop' });
  controller.close();
  assert.equal((await pending).thinking, 'in progress');
});

test('native continuation is omitted when portable content was edited, and never stores URL credentials', async () => {
  const server = mock([
    json({ content: [{ type: 'thinking', thinking: 'old', signature: 'sig' }, { type: 'text', text: 'original' }], stop_reason: 'end_turn' }),
    json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
    json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }),
  ]);
  const settings = profile('anthropic_messages', { baseUrl: 'https://example.test/v1?api_key=private-route-key' });
  const result = await server.gateway.generate(settings, 'private-key', input([{ role: 'user', text: 'go' }]));
  assert.equal(JSON.stringify(result.native).includes('private-route-key'), false);
  await server.gateway.generate(settings, 'private-key', input([result]));
  await server.gateway.generate(settings, 'private-key', input([{ ...result, text: 'edited' }]));
  assert.equal(server.requests[1].body.messages[0].content[0].type, 'thinking');
  assert.deepEqual(server.requests[2].body.messages[0].content, [{ type: 'text', text: 'edited' }]);
});

test('Anthropic continues past thinking-only history without replayable native content', async () => {
  const original = profile('anthropic_messages');
  const completed = mock([json({content: [{type: 'thinking', thinking: 'private', signature: 'signed'}], stop_reason: 'end_turn'})]);
  const signed = await completed.gateway.generate(original, '', input());
  const next = mock([json({content: [{type: 'text', text: 'continued'}], stop_reason: 'end_turn'})]);
  const result = await next.gateway.generate({...original, model: 'other-model'}, '', input([
    {role: 'user', text: 'initial'}, signed,
    {role: 'user', text: 'again'},
    {role: 'assistant', text: '', thinking: 'incomplete thought', calls: [], incomplete: true},
    {role: 'user', text: 'continue'},
  ]));
  assert.equal(result.text, 'continued');
  assert.deepEqual(next.requests[0].body.messages, [{role: 'user', content:
    ['initial', 'again', 'continue'].map(text => ({type: 'text', text}))}]);
});

test('Anthropic places every parallel tool result before intervening user text', async () => {
  const server = mock([json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' })]);
  await server.gateway.generate(profile('anthropic_messages'), 'key', input([
    { role: 'user', text: 'start' },
    { role: 'assistant', text: '', calls: [
      { id: 'a', name: 'calculate', args: {} }, { id: 'b', name: 'calculate', args: {} },
    ] },
    { role: 'tool', results: [{ id: 'a', content: 'first' }] },
    { role: 'user', text: 'additional instruction' },
    { role: 'tool', results: [{ id: 'b', content: 'second' }] },
  ]));
  const blocks = server.requests[0].body.messages[2].content;
  assert.deepEqual(blocks.map((block: any) => block.type), ['tool_result', 'tool_result', 'text']);
  assert.deepEqual(blocks.map((block: any) => block.tool_use_id ?? block.text), ['a', 'b', 'additional instruction']);
});

test('all protocols accept non-stream responses and encode image inputs', async () => {
  for (const protocol of ['anthropic_messages', 'openai_chat_completions', 'openai_responses'] as const) {
    const response = protocol === 'anthropic_messages'
      ? { content: [{ type: 'text', text: 'yes' }], stop_reason: 'end_turn' }
      : protocol === 'openai_chat_completions'
        ? { choices: [{ message: { content: 'yes' }, finish_reason: 'stop' }] }
        : { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'yes' }] }] };
    const server = mock([json(response)]);
    let visible = '';
    const result = await server.gateway.generate(profile(protocol), 'key', {
      ...input([{ role: 'user', text: 'see', attachments: [{ mediaType: 'image/png', data: 'YWJj' }] }]),
      onDelta: (text) => { visible += text; },
    });
    assert.equal(result.text, 'yes');
    assert.equal(result.thinking, undefined);
    assert.equal(result.usage, undefined);
    assert.equal(visible, 'yes');
    const request = JSON.stringify(server.requests[0].body);
    assert.match(request, /image\/png/);
    assert.match(request, /YWJj/);
  }
});

test('all protocols extract non-stream thinking and usage with unknown and zero counts intact', async () => {
  const fixtures = [
    {
      protocol: 'anthropic_messages',
      body: {
        content: [
          { type: 'thinking', thinking: 'First thought', signature: 'signature' },
          { type: 'redacted_thinking', data: 'sealed' },
          { type: 'thinking', thinking: 'Second thought', signature: 'signature' },
          { type: 'text', text: 'Answer' },
        ],
        stop_reason: 'end_turn',
        usage: { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: null, cache_creation_input_tokens: 5 },
      },
      thinking: 'First thought\n\nSecond thought',
      usage: { input: 25, output: 0, cacheWrite: 5 },
    },
    {
      protocol: 'openai_chat_completions',
      body: {
        choices: [{ message: { content: 'Answer', reasoning_content: 'Chat thought' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 28, completion_tokens: 21, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 28 },
      },
      thinking: 'Chat thought',
      usage: { input: 28, output: 21, cacheRead: 0 },
    },
    {
      protocol: 'openai_responses',
      body: {
        status: 'completed',
        output: [
          { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Full thought' }], summary: [{ type: 'summary_text', text: 'Short version' }] },
          { type: 'reasoning', summary: [], encrypted_content: 'sealed' },
          { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Second summary' }] },
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Answer' }] },
        ],
        usage: { input_tokens: 32, output_tokens: 9, input_tokens_details: { cached_tokens: null, cache_write_tokens: 0 } },
      },
      thinking: 'Full thought\n\nSecond summary',
      usage: { input: 32, output: 9, cacheWrite: 0 },
    },
  ] satisfies { protocol: Protocol; body: unknown; thinking: string; usage: TokenUsage }[];
  for (const fixture of fixtures) {
    const server = mock([json(fixture.body)]);
    const visible: string[] = [];
    const thinking: string[] = [];
    const result = await server.gateway.generate(profile(fixture.protocol), '', {
      ...input(), onDelta: (text) => visible.push(text), onThinkingDelta: (text) => thinking.push(text),
    });
    assert.equal(result.thinking, fixture.thinking, fixture.protocol);
    assert.deepEqual(result.usage, fixture.usage, fixture.protocol);
    assert.deepEqual(visible, ['Answer'], fixture.protocol);
    assert.deepEqual(thinking, [fixture.thinking], fixture.protocol);
  }
});

test('compatible Chat endpoints can provide usage with the finishing choice', async () => {
  const settings = profile('openai_chat_completions', { baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3' });
  const server = mock([events([
    { choices: [{ index: 0, delta: { content: 'Answer' }, finish_reason: 'stop' }], usage: {
      prompt_tokens: 50, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 21 },
    } },
    '[DONE]',
  ])]);
  const result = await server.gateway.generate(settings, '', input());
  assert.deepEqual(result.usage, { input: 50, output: 8, cacheRead: 0, cacheWrite: 21 });
  assert.deepEqual(server.requests[0].body.stream_options, { include_usage: true });
  assert.equal(server.requests[0].headers.has('authorization'), false);
});

test('partial usage leaves the unreported input total undefined', async () => {
  const server = mock([json({
    content: [{ type: 'text', text: 'Answer' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: null, output_tokens: '8', cache_read_input_tokens: 42 },
  })]);
  const result = await server.gateway.generate(profile('anthropic_messages'), '', input());
  assert.deepEqual(result.usage, { cacheRead: 42 });
});

test('HTTP errors retry but a later visible stream is preserved', async () => {
  const overloaded = { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } };
  const server = mock([
    json({ error: { message: 'busy' } }, 429),
    events([
      { choices: [{ index: 0, delta: { content: 'old', reasoning_content: 'discard' } }], usage: { prompt_tokens: 100 } },
      overloaded,
    ]),
    events([
      { choices: [{ index: 0, delta: { content: 'new' }, finish_reason: 'stop' }] }, '[DONE]',
    ]),
  ]);
  let visible = '';
  let resets = 0;
  const result = await server.gateway.generate(profile('openai_chat_completions'), 'key', {
    ...input([{ role: 'user', text: 'go' }]),
    onDelta: (text) => { visible += text; },
    onReset: () => { visible = ''; resets++; },
  });
  assert.equal(result.text, 'old');
  assert.equal(result.thinking, 'discard');
  assert.equal(result.incomplete, true);
  assert.equal(server.requests.length, 2);
  assert.equal(resets, 0);
  assert.equal(visible, 'old');
});

test('a partial visible stream is not retried without a reset callback', async () => {
  const server = mock([events([
    { choices: [{ index: 0, delta: { content: 'old' } }] },
    { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } },
  ])]);
  let visible = '';
  const result = await server.gateway.generate(profile('openai_chat_completions'), 'key', {
    ...input([{ role: 'user', text: 'go' }]), onDelta: (text) => { visible += text; },
  });
  assert.equal(result.text, 'old');
  assert.equal(result.incomplete, true);
  assert.equal(visible, 'old');
  assert.equal(server.requests.length, 1);
});

test('reasoning-only partial streams are preserved once presented', async () => {
  const overloaded = { type: 'error', error: { type: 'overloaded_error', message: 'overloaded' } };
  const fixtures = [
    {
      protocol: 'anthropic_messages',
      partial: [
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'old' } },
      ],
      complete: [
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'fresh' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'new' } },
        { type: 'content_block_stop', index: 1 }, { type: 'message_stop' },
      ],
    },
    {
      protocol: 'openai_chat_completions',
      partial: [{ choices: [{ index: 0, delta: { reasoning_content: 'old' } }] }],
      complete: [
        { choices: [{ index: 0, delta: { reasoning_content: 'fresh' } }] },
        { choices: [{ index: 0, delta: { content: 'new' }, finish_reason: 'stop' }] }, '[DONE]',
      ],
    },
    {
      protocol: 'openai_responses',
      partial: [{ type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'old' }],
      complete: [
        { type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'fresh' },
        { type: 'response.output_text.delta', delta: 'new' },
        { type: 'response.completed', response: { status: 'completed', output: [
          { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'fresh' }] },
          { type: 'message', content: [{ type: 'output_text', text: 'new' }] },
        ] } },
      ],
    },
  ] satisfies { protocol: Protocol; partial: unknown[]; complete: unknown[] }[];

  for (const fixture of fixtures) {
    const server = mock([events([...fixture.partial, overloaded]), events(fixture.complete)]);
    let thinking = '';
    let answer = '';
    let resets = 0;
    const retryResult = await server.gateway.generate(profile(fixture.protocol), '', {
      ...input(),
      onDelta: (text) => { answer += text; },
      onThinkingDelta: (text) => { thinking += text; },
      onReset: () => { thinking = ''; answer = ''; resets++; },
    });
    assert.equal(server.requests.length, 2, fixture.protocol);
    assert.equal(resets, 1, fixture.protocol);
    assert.equal(thinking, 'fresh', fixture.protocol);
    assert.equal(answer, 'new', fixture.protocol);
    assert.equal(retryResult.thinking, 'fresh', fixture.protocol);

    const noReset = mock([events([...fixture.partial, overloaded])]);
    let shown = '';
    const partial = await noReset.gateway.generate(profile(fixture.protocol), '', {
      ...input(), onThinkingDelta: (text) => { shown += text; },
    });
    assert.equal(partial.thinking, 'old', fixture.protocol);
    assert.equal(partial.incomplete, true, fixture.protocol);
    assert.equal(shown, 'old', fixture.protocol);
    assert.equal(noReset.requests.length, 1, fixture.protocol);
  }

  const chat = fixtures[1];
  const noThinkingCallback = mock([events([...chat.partial, overloaded]), events(chat.complete)]);
  const result = await noThinkingCallback.gateway.generate(profile(chat.protocol), '', input());
  assert.equal(result.thinking, 'fresh');
  assert.equal(noThinkingCallback.requests.length, 2);
});

test('errors retain HTTP status and server reason while masking credentials', async () => {
  const server = mock([json({ error: { message: 'bad key super-secret; Authorization: Bearer another-secret' } }, 401)]);
  await assert.rejects(server.gateway.generate(profile('openai_chat_completions'), 'super-secret', input()), (error: Error) => {
    assert.match(error.message, /HTTP 401/);
    assert.match(error.message, /bad key/);
    assert.doesNotMatch(error.message, /super-secret|another-secret/);
    return true;
  });
});

test('embedding uses the configured route, retries transient failures and validates vectors', async () => {
  const server = mock([json({ error: 'busy' }, 503), json({ data: [{ embedding: [0.1, 0, -0.2] }] })]);
  const vector = await server.gateway.embed({ id: 'embed', baseUrl: 'http://localhost:8080', model: 'embedding-model' }, 'key', 'text');
  assert.deepEqual(vector, [0.1, 0, -0.2]);
  assert.equal(server.requests[0].url, 'http://localhost:8080/v1/embeddings');
  assert.deepEqual(server.requests[0].body, { model: 'embedding-model', input: 'text' });
  const invalid = mock([json({ data: [{ embedding: ['bad'] }] })]);
  await assert.rejects(invalid.gateway.embed({ id: 'e', baseUrl: 'https://example.test/v1', model: 'm' }, 'key', 'text'), /numeric vector/);
});

test('capability declarations, sampling values and unsupported attachments are checked before sending', async () => {
  const server = mock([]);
  assert.throws(() => validateProfile(profile('anthropic_messages', { temperature: 1.1 })), /temperature/);
  assert.throws(() => validateProfile(profile('openai_responses', { topP: -1 })), /topP/);
  assert.throws(() => validateProfile(profile('openai_responses', { effort: 'high', capabilities: { effort: ['low'] } })), /effort/);
  await assert.rejects(server.gateway.generate(profile('openai_responses', { capabilities: { tools: false } }), 'key', input()), /support tools/);
  await assert.rejects(server.gateway.generate(profile('openai_responses', { capabilities: { images: false } }), 'key', {
    ...input([{ role: 'user', text: 'see', attachments: [{ mediaType: 'image/png', data: 'AA==' }] }]), tools: [],
  }), /support images/);
  await assert.rejects(server.gateway.generate(profile('anthropic_messages'), 'key', {
    ...input([{ role: 'user', text: 'see', attachments: [{ mediaType: 'application/pdf', data: 'AA==' }] }]), tools: [],
  }), /Unsupported model attachment/);
  assert.equal(server.requests.length, 0);
});

test('abort prevents retries and interrupted streams retain their partial output', async () => {
  const server = mock([events([{ choices: [{ index: 0, delta: { content: 'partial' } }] }])]);
  const result = await server.gateway.generate(profile('openai_chat_completions'), 'key', {
    ...input(), onDelta: () => {},
  });
  assert.equal(result.text, 'partial');
  assert.equal(result.incomplete, true);
  assert.equal(server.requests.length, 1);
  const controller = new AbortController();
  controller.abort();
  const aborted = mock([]);
  await assert.rejects(aborted.gateway.generate(profile('anthropic_messages'), 'key', { ...input(), signal: controller.signal }), { name: 'AbortError' });
  assert.equal(aborted.requests.length, 0);
});

test('a transient stream error before any visible text is retried without a reset callback', async () => {
  const server = mock([
    events([{ type: 'error', error: { status: 429, message: 'retry shortly' } }]),
    events([
      { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }, '[DONE]',
    ]),
  ]);
  let visible = '';
  const answer = await server.gateway.generate(profile('openai_chat_completions'), '', {
    ...input(), onDelta: (text) => { visible += text; },
  });
  assert.equal(answer.text, 'ok');
  assert.equal(visible, 'ok');
  assert.equal(server.requests.length, 2);
  assert.equal(server.requests[0].headers.has('authorization'), false);
});

test('OpenAI histories retain tool errors and chat refusals remain visible', async () => {
  const history: Message[] = [
    { role: 'assistant', text: 'trying', calls: [{ id: 'c', name: 'calculate', args: {} }] },
    { role: 'tool', results: [{ id: 'c', content: 'calculation failed', error: true }] },
  ];
  const chat = mock([events([
    { choices: [{ index: 0, delta: { refusal: 'Cannot ' } }] },
    { choices: [{ index: 0, delta: { refusal: 'help.' }, finish_reason: 'stop' }] }, '[DONE]',
  ])]);
  let visible = '';
  const result = await chat.gateway.generate(profile('openai_chat_completions'), 'key', {
    ...input(history), onDelta: (text) => { visible += text; },
  });
  assert.equal(result.text, 'Cannot help.');
  assert.equal(visible, 'Cannot help.');
  assert.match(chat.requests[0].body.messages.at(-1).content, /\[Tool error\]\ncalculation failed/);

  const responses = mock([json({ status: 'completed', output: [] })]);
  await responses.gateway.generate(profile('openai_responses'), 'key', input(history));
  assert.match(responses.requests[0].body.input.at(-1).output, /\[Tool error\]\ncalculation failed/);
});

test('protocol-specific thinking and cache settings reach the provider and reject mismatched modes', async () => {
  const anthropic = mock([json({content: [{type: 'text', text: 'yes'}], stop_reason: 'end_turn'})]);
  const messages: Message[] = [{role: 'user', text: 'go'}];
  const prefs = profile('anthropic_messages', {baseUrl: 'https://example.test/compatible', promptCache: true,
    promptCacheTtl: '1h', anthropicThinking: 'adaptive', effort: 'high'});
  await anthropic.gateway.generate(prefs, '', input(messages));
  assert.equal(new URL(anthropic.requests[0].url).pathname, '/compatible/v1/messages');
  assert.deepEqual(anthropic.requests[0].body.thinking, {type: 'adaptive'});
  assert.deepEqual(anthropic.requests[0].body.system[1].cache_control, {type: 'ephemeral', ttl: '1h'});
  await assert.rejects(anthropic.gateway.generate({...prefs, promptCacheTtl: '24h'}, '', input(messages)), /lifetime/);
  const openai = mock([json({status: 'completed', output: [{type: 'message', role: 'assistant', content: [{type: 'output_text', text: 'yes'}]}]})]);
  await openai.gateway.generate(profile('openai_responses', {promptCache: true, promptCacheKey: 'personal-prefix',
    promptCacheTtl: 'in_memory', effort: 'high'}), '', input(messages));
  const body = openai.requests[0].body;
  assert.equal(body.prompt_cache_key, 'personal-prefix');
  assert.equal(body.prompt_cache_retention, 'in_memory');
  assert.deepEqual(body.include, ['reasoning.encrypted_content']);
});

test('HTTP diagnostics retain the provider reason while omitting echoed image payloads', async () => {
  const image = 'YWJj'.repeat(200);
  const response = mock([json({error: {message: 'Unsupported size', echo: [
    `data:image/png;base64,${image}`, {type: 'base64', media_type: 'image/png', data: image},
  ]}}, 413)]);
  await assert.rejects(response.gateway.generate(profile('openai_chat_completions'), '', input([{role: 'user', text: 'go'}])),
    (error: Error) => /HTTP 413.*Unsupported size/.test(error.message)
      && !error.message.includes(image) && error.message.match(/IMAGE DATA OMITTED/g)?.length === 2);
});

test('failed Responses events retain provider diagnostics and redact the key', async () => {
  const server = mock([events([
    { type: 'response.failed', response: { error: { code: 'invalid_request', message: 'request rejected for private-secret' } } },
  ])]);
  await assert.rejects(server.gateway.generate(profile('openai_responses'), 'private-secret', input()), (error: Error) => {
    assert.match(error.message, /HTTP 200.*invalid_request.*request rejected/);
    assert.doesNotMatch(error.message, /private-secret/);
    return true;
  });
  assert.equal(server.requests.length, 1);
});

test('all stream terminators close open streams with CR, LF and split CRLF separators', async () => {
  const cases: {protocol: Protocol; events: unknown[]}[] = [
    {protocol: 'anthropic_messages', events: [
      {type: 'content_block_start', index: 0, content_block: {type: 'text', text: 'answer'}}, {type: 'message_stop'},
    ]},
    {protocol: 'openai_chat_completions', events: [{choices: [{delta: {content: 'answer'}}]}, '[DONE]']},
    {protocol: 'openai_responses', events: [{type: 'response.output_text.delta', delta: 'answer'},
      {type: 'response.completed', response: {output: [{type: 'message', content: [{type: 'output_text', text: 'answer'}]}]}}]},
  ];
  for (const fixture of cases) for (const separator of ['\r', '\n', '\r\n']) {
    let cancelled = false;
    const payload = fixture.events.map(event => `data: ${event === '[DONE]' ? event : JSON.stringify(event)}${separator}${separator}`).join('');
    const bytes = new TextEncoder().encode(payload);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); },
      cancel() { cancelled = true; },
    });
    const gateway = new ModelGateway(async () => new Response(stream, {headers: {'content-type': 'text/event-stream'}}));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      gateway.generate(profile(fixture.protocol), '', input()),
      new Promise<never>((_, reject) => {timer = setTimeout(() => reject(new Error('waited for EOF')), 1_000);}),
    ]).finally(() => clearTimeout(timer));
    assert.equal(result.text, 'answer', `${fixture.protocol} ${JSON.stringify(separator)}`);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cancelled, true, `${fixture.protocol} stream cancelled`);
  }
  let cancelled = false;
  const hangingCancel = new ReadableStream<Uint8Array>({
    start(controller) {controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));},
    cancel() {cancelled = true; return new Promise<void>(() => {});},
  });
  const gateway = new ModelGateway(async () => new Response(hangingCancel, {headers: {'content-type': 'text/event-stream'}}));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([gateway.generate(profile('openai_chat_completions'), '', input()),
    new Promise<never>((_, reject) => {timer = setTimeout(() => reject(new Error('waited for cancel')), 1_000);}),
  ]).finally(() => clearTimeout(timer));
  assert.equal(cancelled, true);
});

test('truncation and thinking-only responses survive for every protocol and transport', async () => {
  const fixtures: {protocol: Protocol; body: unknown; stream: unknown[]}[] = [
    {protocol: 'anthropic_messages', body: {stop_reason: 'max_tokens', content: [
      {type: 'thinking', thinking: 'thought'}, {type: 'text', text: 'partial'},
    ]}, stream: [
      {type: 'content_block_start', index: 0, content_block: {type: 'thinking', thinking: 'thought'}},
      {type: 'content_block_start', index: 1, content_block: {type: 'text', text: 'partial'}},
      {type: 'message_delta', delta: {stop_reason: 'max_tokens'}}, {type: 'message_stop'},
    ]},
    {protocol: 'openai_chat_completions', body: {choices: [{finish_reason: 'length', message: {
      content: 'partial', reasoning_content: 'thought',
    }}]}, stream: [
      {choices: [{delta: {content: 'partial', reasoning_content: 'thought'}, finish_reason: 'length'}]}, '[DONE]',
    ]},
    {protocol: 'openai_responses', body: {status: 'incomplete', output: [
      {type: 'reasoning', content: [{type: 'reasoning_text', text: 'thought'}]},
      {type: 'message', content: [{type: 'output_text', text: 'partial'}]},
    ]}, stream: [
      {type: 'response.reasoning_text.delta', output_index: 0, content_index: 0, delta: 'thought'},
      {type: 'response.output_text.delta', delta: 'partial'},
      {type: 'response.incomplete', response: {status: 'incomplete', output: []}},
    ]},
  ];
  for (const fixture of fixtures) for (const response of [json(fixture.body), events(fixture.stream)]) {
    const result = await mock([response]).gateway.generate(profile(fixture.protocol), '', input());
    assert.equal(result.text, 'partial', fixture.protocol);
    assert.equal(result.thinking, 'thought', fixture.protocol);
    assert.equal(result.incomplete, true, fixture.protocol);
  }
  const onlyThinking = mock([json({choices: [{finish_reason: 'stop', message: {content: null, reasoning_content: 'thought'}}]})]);
  const result = await onlyThinking.gateway.generate(profile('openai_chat_completions'), '', input());
  assert.equal(result.text, '');
  assert.equal(result.thinking, 'thought');
});

test('Responses prefers final text and uses the stream only as a fallback', async () => {
  for (const [finalText, expected] of [['', 'draft'], ['draft completed', 'draft completed'], ['different', 'different']]) {
    const result = await mock([events([
      {type: 'response.output_text.delta', delta: 'draft'},
      {type: 'response.completed', response: {output: finalText ? [{type: 'message', content: [{type: 'output_text', text: finalText}]}] : []}},
    ])]).gateway.generate(profile('openai_responses'), '', input());
    assert.equal(result.text, expected);
  }
  const short = {type: 'message', content: [{type: 'output_text', text: 'draft'}]};
  const full = {type: 'message', content: [{type: 'output_text', text: 'draft completed'}]};
  const result = await mock([events([
    {type: 'response.output_item.done', output_index: 0, item: short},
    {type: 'response.completed', response: {output: [full]}},
  ])]).gateway.generate(profile('openai_responses'), '', input());
  assert.equal(result.text, 'draft completed');
});

test('no-argument calls accept whitespace and missing or null values', async () => {
  for (const args of ['   \n', undefined, null]) {
    const chat = mock([json({choices: [{finish_reason: 'tool_calls', message: {tool_calls: [
      {id: 'call', function: {name: 'calculate', arguments: args}},
    ]}}]})]);
    assert.deepEqual((await chat.gateway.generate(profile('openai_chat_completions'), '', input())).calls,
      [{id: 'call', name: 'calculate', args: {}}]);
  }
  const anthropic = mock([events([
    {type: 'content_block_start', index: 0, content_block: {type: 'tool_use', id: 'call', name: 'calculate', input: {}}},
    {type: 'content_block_delta', index: 0, delta: {type: 'input_json_delta', partial_json: null}},
    {type: 'content_block_stop', index: 0}, {type: 'message_stop'},
  ])]);
  assert.deepEqual((await anthropic.gateway.generate(profile('anthropic_messages'), '', input())).calls,
    [{id: 'call', name: 'calculate', args: {}}]);
  const responses = mock([
    json({status: 'completed', output: [{type: 'function_call', call_id: 'call', name: 'calculate', arguments: '  '}]}),
    json({status: 'completed', output: []}),
  ]);
  const first = await responses.gateway.generate(profile('openai_responses'), '', input());
  await responses.gateway.generate(profile('openai_responses'), '', input([first, {role: 'tool', results: [{id: 'call', content: 'ok'}]}]));
  assert.equal(responses.requests[1].body.input.find((item: any) => item.type === 'function_call').arguments, '{}');
});

test('retries use three exponential delays, respect Retry-After and cancel during backoff', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const statuses = [408, 409, 429];
  let attempts = 0;
  const gateway = new ModelGateway(async () => {
    const status = statuses[attempts++];
    return status ? new Response('busy', {status, headers: status === 429 ? {'retry-after': '5'} : {}})
      : json({choices: [{message: {content: 'success'}, finish_reason: 'stop'}]});
  });
  const pending = gateway.generate(profile('openai_chat_completions'), '', input());
  for (const [count, delay] of [[1, 1_000], [2, 2_000], [3, 5_000]]) {
    await flush();
    assert.equal(attempts, count);
    t.mock.timers.tick(delay - 1);
    await flush();
    assert.equal(attempts, count);
    t.mock.timers.tick(1);
  }
  assert.equal((await pending).text, 'success');
  assert.equal(attempts, 4);

  const controller = new AbortController();
  let requests = 0;
  const retry = new ModelGateway(async () => {requests++; return new Response('busy', {status: 503});})
    .generate(profile('openai_chat_completions'), '', {...input(), signal: controller.signal});
  const cancelled = assert.rejects(retry, {name: 'AbortError'});
  await flush();
  controller.abort();
  await cancelled;
  t.mock.timers.tick(10_000);
  assert.equal(requests, 1);
});

test('embedding timeout is configurable and cancellation also works without a deadline', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const signals: AbortSignal[] = [];
  const gateway = new ModelGateway(async (_url, init) => {
    signals.push(init!.signal!);
    return new Promise<Response>(() => {});
  });
  const profile = {id: 'embed', baseUrl: 'https://example.test/v1', model: 'm'};
  const controller = new AbortController();
  const pending = gateway.embed(profile, '', 'text', controller.signal);
  const cancelled = assert.rejects(pending, {name: 'AbortError'});
  await flush();
  t.mock.timers.tick(500_000);
  assert.equal(signals[0].aborted, false);
  controller.abort();
  await cancelled;

  const stop = new AbortController();
  const limited = gateway.embed({...profile, timeoutMs: 500}, '', 'text', stop.signal);
  const stopped = assert.rejects(limited, {name: 'AbortError'});
  await flush();
  t.mock.timers.tick(500);
  await flush();
  assert.equal(signals[1].aborted, true);
  stop.abort();
  await stopped;
});

test('broken JSON response bodies retry while malformed JSON is rejected without retrying', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const broken = () => new Response(new ReadableStream({start(controller) {controller.error(new TypeError('disconnected'));}}),
    {headers: {'content-type': 'application/json'}});
  const generation = mock([broken(), json({choices: [{finish_reason: 'stop', message: {content: 'ok'}}]})]);
  const answer = generation.gateway.generate(profile('openai_chat_completions'), '', input());
  await flush();
  t.mock.timers.tick(1_000);
  assert.equal((await answer).text, 'ok');
  const embedding = mock([broken(), json({data: [{embedding: [1, 2]}]})]);
  const vector = embedding.gateway.embed({id: 'e', baseUrl: 'https://example.test/v1', model: 'm'}, '', 'text');
  await flush();
  t.mock.timers.tick(1_000);
  assert.deepEqual(await vector, [1, 2]);
  const malformed = mock([new Response('invalid', {headers: {'content-type': 'application/json'}})]);
  await assert.rejects(malformed.gateway.generate(profile('openai_chat_completions'), '', input()), /Invalid model response JSON/);
  assert.equal(malformed.requests.length, 1);
});

test('provider URLs preserve queries, send Basic credentials safely and replace protocol endpoints', async () => {
  const baseUrl = 'https://alice:p%40ss@example.test/v1/chat/completions?api_key=query-secret&version=1';
  assert.equal(providerUrl(baseUrl), baseUrl);
  const provider = {id: 'provider', name: 'Local', protocol: 'openai_responses' as const, baseUrl};
  const generation = generationConfig(provider, 'model', {model: 'm'});
  assert.equal(generation.maxOutputTokens, 16_384);
  assert.equal(generation.timeoutMs, 0);
  assert.equal(generationConfig(provider, 'small', {model: 'm', contextWindow: 4_096}).maxOutputTokens, 2_048);
  assert.equal(embeddingConfig(provider, 'embed', {model: 'm', timeoutMs: 2_000}).timeoutMs, 2_000);
  assert.throws(() => generationConfig(provider, 'bad', {model: 'm', timeoutMs: -1}), /timeoutMs/);
  assert.throws(() => embeddingConfig(provider, 'bad', {model: 'm', timeoutMs: 1.5}), /timeoutMs/);
  let observedUrl = '';
  let auth = '';
  let diagnostic = '';
  const gateway = new ModelGateway(async (url, init) => {
    observedUrl = String(url);
    auth = new Headers(init?.headers).get('authorization') ?? '';
    return json({status: 'completed', output: []});
  });
  await gateway.generate(generation, '', {...input(), onAttempt: async request => {
    diagnostic = request.url;
    return async () => {};
  }});
  assert.equal(observedUrl, 'https://example.test/v1/responses?api_key=query-secret&version=1');
  assert.equal(auth, `Basic ${btoa('alice:p@ss')}`);
  assert.equal(diagnostic, 'https://example.test/v1/responses');
});

test('Basic authentication and query parameters work with the real fetch implementation', async t => {
  const requests: {url?: string; auth?: string}[] = [];
  const server = createServer((request, response) => {
    requests.push({url: request.url, auth: request.headers.authorization});
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({choices: [{message: {content: 'ok'}, finish_reason: 'stop'}]}));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const port = (server.address() as {port: number}).port;
  const baseUrl = `http://alice:p%40ss@127.0.0.1:${port}/v1?token=query`;
  const result = await new ModelGateway().generate(profile('openai_chat_completions', {baseUrl}), '', input());
  assert.equal(result.text, 'ok');
  assert.deepEqual(requests, [{url: '/v1/chat/completions?token=query', auth: `Basic ${btoa('alice:p@ss')}`}]);
});

test('model listing follows more than 20 pages and strips Basic credentials across redirects', async () => {
  const requests: {url: string; auth: string | null}[] = [];
  let pages = 0;
  const gateway = new ModelGateway(async (url, init) => {
    requests.push({url: String(url), auth: new Headers(init?.headers).get('authorization')});
    if (requests.length === 1) return new Response(null, {status: 302, headers: {location: 'https://other.test/v1/models'}});
    pages++;
    return json({data: [{id: `model-${pages}`}], has_more: pages < 25, last_id: `model-${pages}`});
  });
  const models = await gateway.fetchModels({protocol: 'anthropic_messages', baseUrl: 'https://alice:secret@example.test/v1'}, '');
  assert.equal(models.length, 25);
  assert.equal(models.at(-1), 'model-25');
  assert.equal(requests[0].auth, `Basic ${btoa('alice:secret')}`);
  assert.equal(requests[1].auth, null);
  assert.equal(new URL(requests[0].url).username, '');
});

test('a model list returns collected pages when the listing times out', async () => {
  let count = 0;
  const gateway = new ModelGateway(async () => {
    count++;
    if (count === 1) return json({data: [{id: 'first'}], has_more: true, last_id: 'first'});
    return new Promise<Response>(() => {});
  });
  assert.deepEqual(await gateway.fetchModels({protocol: 'anthropic_messages', baseUrl: 'https://example.test/v1'}, '', undefined,
    {timeoutMs: 20}), ['first']);
});

test('failing attempt diagnostics cannot fail generation or leak URL credentials', async () => {
  const response = () => json({choices: [{message: {content: 'ok'}, finish_reason: 'stop'}]});
  const settings = profile('openai_chat_completions', {baseUrl: 'https://user:pass@example.test/v1?token=secret'});
  const first = mock([response()]);
  assert.equal((await first.gateway.generate(settings, '', {...input(), onAttempt: async () => {throw new Error('storage failed');}})).text, 'ok');
  const second = mock([response()]);
  const answer = await second.gateway.generate(settings, '', {...input(), onAttempt: async request => {
    assert.doesNotMatch(request.url, /user|pass|token|secret/);
    return async () => {throw new Error('storage failed');};
  }});
  assert.equal(answer.text, 'ok');
  const stalled = mock([response(), response()]);
  const never = () => new Promise<never>(() => {});
  assert.equal((await stalled.gateway.generate(settings, '', {...input(), onAttempt: never})).text, 'ok');
  assert.equal((await stalled.gateway.generate(settings, '', {...input(), onAttempt: async () => never})).text, 'ok');
  const credentials = btoa('user:pass');
  const error = mock([new Response(`proxy rejected Basic ${credentials}`, {status: 401})]);
  await assert.rejects(error.gateway.generate(settings, '', input()), (failure: Error) => !failure.message.includes(credentials));
});
