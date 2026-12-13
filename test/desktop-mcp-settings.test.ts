import assert from 'node:assert/strict';
import test from 'node:test';
import type {Storage} from '../src/core/storage.js';
import {McpSettings} from '../src/desktop/mcp-settings.js';
import type {DesktopTools} from '../src/desktop/tools/index.js';

function memory(): Storage {
  const data = new Map<string, string>();
  return {
    async get(key) { return data.get(key) ?? null; },
    async list(prefix) { return [...data].filter(([key]) => key.startsWith(prefix)); },
    async set(entries) { for (const [key, value] of entries) value === null ? data.delete(key) : data.set(key, value); },
  };
}

test('MCP settings reveal ordinary values and distinguish empty values from deletion', async () => {
  const desktop = {mcpStatus: () => ({}), refreshMcp: async () => {}} as unknown as DesktopTools;
  const settings = new McpSettings(desktop, memory(), memory());
  await settings.start();
  await settings.call('mcp.save', {server: {id: 'local', transport: 'stdio', command: 'node', env: {EMPTY: '', MODE: 'production'}}});
  assert.deepEqual((await settings.call('mcp.get', {id: 'local'}) as {env: object}).env, {EMPTY: '', MODE: 'production'});
  await settings.call('mcp.save', {server: {id: 'local', transport: 'stdio', command: 'node', env: {EMPTY: null, MODE: ''}, timeoutMs: 500_000}});
  const saved = await settings.call('mcp.get', {id: 'local'}) as {env: object; timeoutMs: number};
  assert.deepEqual(saved.env, {MODE: ''});
  assert.equal(saved.timeoutMs, 500_000);
  await settings.call('mcp.save', {server: {id: 'local', transport: 'http', url: 'http://user:pass@localhost:1234/mcp?key=value', headers: {'X-Mode': ''}}});
  const changed = await settings.call('mcp.get', {id: 'local'}) as {headers: object; env?: object; url: string};
  assert.deepEqual(changed.headers, {'x-mode': ''});
  assert.equal(changed.env, undefined);
  assert.match(changed.url, /user:pass@localhost:1234/);
});
