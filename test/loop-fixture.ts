import { setTimeout as delay } from 'node:timers/promises';
import { Nexus, type NexusOptions } from '../src/core/nexus.js';
import type { Storage } from '../src/core/storage.js';
import type { Channel, RunView, Snapshot } from '../src/core/types.js';
import type { ModelProfile } from '../src/model/index.js';

export class Memory implements Storage {
  readonly values = new Map<string, string>();
  readonly reads: {prefix?: string; newest?: number; rows: number}[] = [];

  async get(key: string) { return this.values.get(key) ?? null; }

  private ordered() {
    return [...this.values].sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1);
  }

  async list(prefix: string, newest?: number, before?: string) {
    const matches = this.ordered().filter(([key]) => key.startsWith(prefix) && (before === undefined || key < before));
    const result = newest === undefined ? matches : matches.slice(-newest);
    this.reads.push({prefix, newest, rows: result.length});
    return result;
  }

  async range(start: string, end: string) {
    const result = this.ordered().filter(([key]) => key >= start && key < end);
    this.reads.push({rows: result.length});
    return result;
  }

  async set(entries: [string, string | null][]) {
    for (const [key, value] of entries) {
      if (value === null) this.values.delete(key);
      else this.values.set(key, value);
    }
  }
}

export const profile: ModelProfile = {
  id: 'fixture', protocol: 'openai_chat_completions', model: 'test',
  baseUrl: 'https://model.example.test/v1', contextWindow: 60_000, maxOutputTokens: 1_024,
  capabilities: {tools: true},
};
export type Request = {messages: {role: string; content: unknown}[]; tools?: unknown[]; model: string};
export const use = (name: string, args: Record<string, unknown> = {}, id = name) =>
  ({id, type: 'function', function: {name, arguments: JSON.stringify(args)}});
export const answer = (content: string, extras: Record<string, unknown> = {}, usage?: unknown) =>
  Response.json({choices: [{message: {content, ...extras}, finish_reason: 'stop'}], usage});
export const tools = (...tool_calls: ReturnType<typeof use>[]) => answer('', {tool_calls});
export const finishWork = (result: string) => answer(result);
export const fake = (reply: (request: Request, signal?: AbortSignal | null) => Response | Promise<Response>): typeof fetch =>
  async (_url, init) => reply(JSON.parse(String(init?.body)) as Request, init?.signal);
export const lastUser = (body: Request) => String(body.messages.findLast(message => message.role === 'user')?.content ?? '');
export const isReport = (body: Request) => body.messages.some(message => message.role === 'system' && String(message.content).includes('简要回报'));
export const desktop = (tools: NonNullable<NexusOptions['desktop']>['tools'] = () => []): NonNullable<NexusOptions['desktop']> =>
  ({workspace: async value => value, writeKey: async value => value, tools});

export async function until<T>(read: () => Promise<T | undefined>, label: string, timeout = 4_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await delay(10);
  }
  throw new Error(`Waited for ${label}`);
}

export function state(channel: Channel, id: string, status?: RunView['status']) {
  return until(async () => {
    const run = (await channel.call<Snapshot>('snapshot')).runs.find(item => item.id === id);
    return run && (status === undefined || run.status === status) ? run : undefined;
  }, `${id} ${status ?? ''}`);
}

export async function setup(options: Partial<NexusOptions> = {}) {
  const config: NexusOptions = {platform: 'android', store: new Memory(), secrets: new Memory(),
    fetcher: fake(() => answer('reply')), ...options};
  const nexus = new Nexus(config);
  await nexus.start();
  const channel = nexus.channel({id: 'test-owner'});
  await channel.call('model.save', {profile});
  return {config, nexus, channel};
}
