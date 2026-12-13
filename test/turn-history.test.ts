import assert from 'node:assert/strict';
import test from 'node:test';
import { groupTurns } from '../src/core/history.js';
import type { History } from '../src/core/types.js';

const source = (at: number) => ({kind: 'owner' as const, channelId: 'test', at});
const user = (text: string, at = 1): History => ({role: 'user', text, source: source(at)});
const reply = (text: string): History => ({role: 'assistant', text, calls: []});
const call = (id: string): History => ({role: 'assistant', text: '', calls: [{id, name: 'read', args: {}}]});
const result = (id: string): History => ({role: 'tool', results: [{id, content: 'result'}]});

test('turns follow compaction boundaries and use absolute half-open positions', () => {
  const messages: History[] = [
    user('first\n question', 10), call('a'), result('a'), user('supplement', 11), call('b'), result('b'), reply('done'),
    {role: 'event', text: 'work finished', source: source(20)}, reply('acknowledged'),
    {role: 'user', text: '', source: source(30), files: [{id: 'f', name: 'image.png', mediaType: 'image/png', size: 1}]},
    call('c'), result('c'),
  ];
  assert.deepEqual(groupTurns(messages, 40), [
    {start: 40, end: 47, at: 10, preview: 'first question'},
    {start: 47, end: 49, at: 20, preview: 'work finished'},
    {start: 49, end: 52, at: 30, preview: '附件：image.png'},
  ]);
  assert.deepEqual(groupTurns([]), []);
});

test('turns preserve prefix records, incomplete turns and readable previews', () => {
  const long = '😀'.repeat(101);
  const messages: History[] = [reply('earlier answer'), user(long), user('additional input'), call('x'), result('x')];
  assert.deepEqual(groupTurns(messages), [
    {start: 0, end: 1, preview: 'earlier answer'},
    {start: 1, end: 5, at: 1, preview: `${'😀'.repeat(100)}…`},
  ]);
  assert.deepEqual(groupTurns([call('x'), result('x')]), [{start: 0, end: 2, preview: '无文字内容'}]);
});
